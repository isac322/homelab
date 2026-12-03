# Pass the Alloy and stack Helm renders, then the manifests for monitors deployed outside the stack.
# ruby tools/check-monitoring-rbac.rb alloy.yaml stack.yaml external-monitors.yaml
require 'yaml'

abort 'expected Alloy, kube-prometheus-stack, and external monitor manifests' unless ARGV.length >= 3

alloy, stack, *external_monitors = ARGV.map { |file| YAML.load_stream(File.read(file)).compact }

def assert(condition, message)
  abort message unless condition
end

def object(manifests, kind, name, namespace = nil)
  manifests.find do |doc|
    doc['kind'] == kind && doc.dig('metadata', 'name') == name &&
      (namespace.nil? || doc.dig('metadata', 'namespace') == namespace)
  end ||
    abort("missing #{kind}/#{name}")
end

def grants(manifests, namespace, account, resource)
  groups = ['system:authenticated', 'system:serviceaccounts', "system:serviceaccounts:#{namespace}"]
  user = "system:serviceaccount:#{namespace}:#{account}"
  manifests.map do |binding|
    next unless %w[ClusterRoleBinding RoleBinding].include?(binding['kind'])
    next unless binding.fetch('subjects', []).any? do |subject|
      case subject['kind']
      when 'ServiceAccount'
        subject['name'] == account && (subject['namespace'] || binding.dig('metadata', 'namespace')) == namespace
      when 'Group' then groups.include?(subject['name'])
      when 'User' then subject['name'] == user
      end
    end

    ref = binding.fetch('roleRef')
    scope = binding['kind'] == 'RoleBinding' ? binding.dig('metadata', 'namespace') : nil
    kind = ref.fetch('kind')
    role = object(manifests, kind, ref.fetch('name'), kind == 'Role' ? scope : nil)
    verbs = role.fetch('rules').flat_map do |rule|
      core = (rule.fetch('apiGroups', []) & ['', '*']).any?
      allowed = (rule.fetch('resources', []) & [resource, '*']).any?
      core && allowed ? rule.fetch('verbs') : []
    end
    next if verbs.empty?
    [scope, verbs.sort]
  end.compact
end

assert(grants(alloy, 'kube-system', 'alloy', 'secrets').empty?, 'Alloy can read Secrets')
assert(grants(alloy, 'kube-system', 'alloy', 'pods') == [[nil, %w[get list watch]]] &&
       grants(alloy, 'kube-system', 'alloy', 'pods/log') == [[nil, ['get']]], 'Alloy needs cluster-wide pod log discovery')
assert(grants(stack, 'prometheus', 'shared-kube-state-metrics', 'secrets').empty?, 'KSM can read Secrets')
assert(grants(stack, 'prometheus', 'shared-grafana', 'secrets') == [['prometheus', %w[get list watch]]],
       'Grafana Secret access must be read-only in prometheus')
assert(grants(stack, 'prometheus', 'shared-grafana', 'configmaps').include?([nil, %w[get list watch]]),
       'Grafana needs cluster-wide ConfigMap reads to discover dashboards')
assert(grants(stack, 'prometheus', 'shared-operator', 'secrets') == [['prometheus', %w[create delete get list update watch]]],
       'Prometheus Operator Secret access must be limited to its workload namespace')

containers = ->(name) { object(stack, 'Deployment', name).dig('spec', 'template', 'spec', 'containers') }
sidecars = containers.call('shared-grafana').to_h do |container|
  [container['name'], container.fetch('env', []).to_h { |env| env.values_at('name', 'value') }]
end
%w[dashboard datasources alerts].zip([['configmap', 'ALL'], ['configmap', nil], ['secret', nil]]).each do |sidecar, scope|
  assert(sidecars.fetch("grafana-sc-#{sidecar}").values_at('RESOURCE', 'NAMESPACE') == scope,
         "Grafana #{sidecar} sidecar must use the expected resource and namespace")
end

ksm = containers.call('shared-kube-state-metrics').first.fetch('args')
collectors = ksm.find { |arg| arg.start_with?('--resources=') }.delete_prefix('--resources=').split(',')
assert(!collectors.include?('secrets') && collectors.include?('deployments'), 'KSM collector scope is incorrect')
operator = containers.call('shared-operator').first.fetch('args')
required = %w[--prometheus-instance-namespaces=prometheus --alertmanager-instance-namespaces=prometheus
              --alertmanager-config-namespaces=prometheus --watch-referenced-objects-in-all-namespaces=false]
assert((required - operator).empty? && operator.none? { |arg| arg.start_with?('--namespaces=', '--deny-namespaces=') },
       'Operator must use local Secret informers without restricting monitor and rule discovery')

def secret_selector?(value)
  case value
  when Hash
    return true if value.key?('name') && value.key?('key')

    value.any? { |key, child| key != 'configMap' && secret_selector?(child) }
  when Array
    value.any? { |child| secret_selector?(child) }
  else
    false
  end
end

(stack + external_monitors.flatten(1)).each do |monitor|
  kind = monitor['kind']
  next unless %w[ServiceMonitor PodMonitor Probe ScrapeConfig].include?(kind)

  namespace, name = monitor.fetch('metadata').values_at('namespace', 'name')
  assert(namespace && !namespace.empty?, "set the destination namespace for #{kind}/#{name}")
  next if namespace == 'prometheus'

  assert(!secret_selector?(monitor.fetch('spec')), "#{kind}/#{namespace}/#{name} requires a cross-namespace Secret read")
end

puts 'Monitoring RBAC and workload scopes passed'
