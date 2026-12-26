// SPDX-License-Identifier: GPL-2.0
/*
 * rxtail_observer: find out why received frames end with old RX buffer bytes
 * on RK3588 + RTL8125B (homelab#385), without touching the driver.
 *
 * The r8125 driver copies each frame to an skb, calls
 * dma_sync_single_for_device() [hook A], passes the skb to napi_gro_receive()
 * [hook B] and only then gives the buffer back to the NIC. Between the copy and
 * hook B the buffer must not change. Hook B checks the copy against the FCS that
 * the NIC stored after the frame. When that fails, it reads the same buffer
 * again for up to 50 us:
 *
 *   late        the copy was wrong, a later read of the same buffer was right
 *   late_fcs    the same, but only the FCS was missing and the copy is correct
 *   persistent  the buffer stayed wrong
 *   undecided   the time budget ran out before 50 us
 *
 * What it never does: write to device registers, descriptors, RX buffers, skbs,
 * files or block devices; allocate, lock or sleep in a hook. Besides loads, the
 * only instruction it runs on foreign memory is "dc civac" (clean and
 * invalidate), and only on cache lines on which the driver's own
 * dma_sync_single_for_cpu() has just done the same. Those lines are clean, so
 * nothing is written back. Frames whose FCS lies in the next line are skipped.
 *
 * On link loss, r8125 frees the RX buffers without stopping NAPI. It first turns
 * the carrier off and resets the NIC, which takes at least 4 ms. See look().
 *
 * Results: /sys/kernel/debug/rxtail_observer/{stats,events}, root only. The
 * events contain packet payload. Read them with analyze.py.
 */
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/module.h>
#include <linux/crc32.h>
#include <linux/debugfs.h>
#include <linux/device.h>
#include <linux/dma-map-ops.h>
#include <linux/etherdevice.h>
#include <linux/ftrace.h>
#include <linux/hash.h>
#include <linux/if_vlan.h>
#include <linux/iommu.h>
#include <linux/mm.h>
#include <linux/netdevice.h>
#include <linux/rtnetlink.h>
#include <linux/reboot.h>
#include <linux/seq_file.h>
#include <linux/timekeeping.h>
#include <linux/tracepoint.h>
#include <linux/vmalloc.h>
#include <asm/cacheflush.h>
#include <asm/cputype.h>

#define MAXF		1536		/* largest frame + FCS checked */
#define TAIL_LINES	2
#define TAIL_MAX	256
#define NREC		128
#define SLOT_BITS	11
#define SLOT_PROBES	8
#define FCS_RESIDUE	0xdebb20e3	/* crc32_le() of a frame with its FCS */
#define NO_FCS_LIMIT	1000		/* give up when no FCS was ever valid */
/*
 * At 1 Gb/s, minimum-size frames fill the 256 descriptors of a ring in 172 us.
 * The checks (up to max_busy_pct of each millisecond) return descriptors all the
 * time. Only the waits do not, so they get 60 us in 100 ms.
 */
#define BUSY_WINDOW_NS	NSEC_PER_MSEC
#define WAIT_WINDOW_NS	(100 * NSEC_PER_MSEC)
#define WAIT_BUDGET_NS	(60 * NSEC_PER_USEC)
#define REPEAT_WATCH_NS	(10 * NSEC_PER_USEC)
#define PAIR_LIMIT_NS	(50 * NSEC_PER_USEC)	/* from hook A to hook B */

static char *ifname;
module_param(ifname, charp, 0444);
MODULE_PARM_DESC(ifname, "Interface to observe (required).");
static unsigned int seconds = 4 * 24 * 3600;
module_param(seconds, uint, 0444);
MODULE_PARM_DESC(seconds, "Stop observing after this time (default 4 days).");
static unsigned int max_busy_pct = 15;
module_param(max_busy_pct, uint, 0444);
MODULE_PARM_DESC(max_busy_pct, "Skip frames when the checks use more of a CPU than this (1-50).");

/* When to read a wrong buffer again, in ns after the copy */
static const u32 reread_at[] = {
	0, 500, 1000, 2000, 5000, 10000, 20000, 50000
};

enum { LATE = 1, LATE_FCS, PERSISTENT, UNDECIDED };

/* Read by analyze.py. Keep both in sync. */
struct rec {
	u32 ready, class;
	u64 real_ns, dma;
	u64 t_copy;		/* CLOCK_MONOTONIC_RAW, right after the copy */
	u32 cpu, len;		/* len is without the FCS */
	u32 gap_ns;		/* since the previous frame on this CPU */
	u32 t_first_ns;		/* end of the first look at the tail, after t_copy */
	u32 t_bad_ns;		/* start of the last look that was wrong, 0 = the copy */
	u32 t_good_ns;		/* end of the first full look with a valid FCS, 0 = never */
	u32 samples;
	u32 prev_len;		/* known bytes in prev[] */
	u32 tail_ok;		/* the first look had the right tail already */
	u32 pad;
	u8 copy[MAXF];		/* what the driver delivered (no FCS) */
	u8 now[MAXF];		/* the buffer at the last look, with FCS */
	u8 prev[MAXF];		/* the buffer before this frame */
};

/* What each RX buffer held after its last frame */
struct slot {
	u64 key;
	u32 gen, known;		/* data[0..known) is what the buffer holds */
	u8 data[MAXF];
};

#define COUNTERS(X)								\
	X(frames) X(ok) X(late) X(late_fcs) X(persistent) X(undecided)		\
	X(before_fcs) X(repeat) X(repeat_unwatched) X(skip_busy) X(skip_vlan) X(skip_fcs_line)	\
	X(skip_shape) X(unpaired)						\
	X(no_slot) X(no_record) X(busy_ns) X(max_ns)

struct pcpu {
	bool pending, busy;
	u32 size;
	u64 dma, t_copy, t_last;
	u64 busy_start, busy_used, wait_start, wait_used;
#define X(n) u64 n;
	COUNTERS(X)
#undef X
	u8 tail[TAIL_MAX];
	u8 now[MAXF];
};

static struct pcpu __percpu *pc;
static struct slot *slots;
static struct rec *recs;
static atomic_t nrec = ATOMIC_INIT(0);

/* t_ndev is valid until the notifier has seen it go. t_dev is only compared. */
static const struct net_device *t_ndev;
static const struct device *t_dev;
static unsigned long t_text, t_text_size;	/* the driver's code */

static bool armed, fcs_seen;
static u32 generation = 1;	/* grows when the RX buffers may have been replaced */
static const char *stop_reason = "running";
static struct tracepoint *gro_tp;
static bool tp_on, ftrace_on;
static DEFINE_MUTEX(hook_lock);
static struct dentry *dir;
static struct debugfs_blob_wrapper blob;
static u32 line;

static void stop_work_fn(struct work_struct *w);
static DECLARE_DELAYED_WORK(stop_work, stop_work_fn);

static void disarm(const char *why)
{
	if (xchg(&armed, false)) {
		WRITE_ONCE(stop_reason, why);
		mod_delayed_work(system_wq, &stop_work, 0);
	}
}

/* Hook A: the driver has copied the frame and still owns the buffer. */
static void notrace on_sync(unsigned long ip, unsigned long parent_ip,
			    struct ftrace_ops *op, struct ftrace_regs *fregs)
{
	const struct pt_regs *regs = ftrace_get_regs(fregs);
	struct pcpu *p;

	if (!regs || (const struct device *)regs->regs[0] != t_dev ||
	    (u32)regs->regs[3] != DMA_FROM_DEVICE || parent_ip - t_text >= t_text_size ||
	    !READ_ONCE(armed) || !in_softirq())
		return;
	p = this_cpu_ptr(pc);
	if (p->busy)
		return;
	if (p->pending)
		p->unpaired++;
	p->dma = regs->regs[1];
	p->size = regs->regs[2];
	p->t_copy = ktime_get_raw_fast_ns();
	p->pending = true;
}

/*
 * The only place that touches an RX buffer: drop the cached lines of buf[0..len)
 * so that the load comes from memory, and copy them to dst.
 *
 * Callers stay within the lines that the driver has just synced for the CPU.
 * Interrupts are off, so a look takes a few microseconds, while the driver frees
 * the buffers at least 4 ms after it has turned the carrier off.
 */
static bool look(const u8 *buf, u8 *dst, u32 len)
{
	unsigned long flags, a;
	bool ours;

	local_irq_save(flags);
	ours = READ_ONCE(armed) && netif_carrier_ok(t_ndev);
	if (ours) {
		for (a = ALIGN_DOWN((unsigned long)buf, line); a < (unsigned long)buf + len; a += line)
			asm volatile("dc civac, %0" : : "r" (a) : "memory");
		dsb(sy);
		memcpy(dst, buf, len);
	}
	local_irq_restore(flags);
	return ours;
}

static struct slot *find_slot(u64 dma)
{
	u32 i, h = hash_64(dma >> 11, SLOT_BITS);

	for (i = 0; i < SLOT_PROBES; i++) {
		struct slot *s = &slots[(h + i) & ((1 << SLOT_BITS) - 1)];
		u64 key = READ_ONCE(s->key);

		if (!key)
			key = cmpxchg64(&s->key, 0, dma) ?: dma;
		if (key == dma) {
			if (s->gen != READ_ONCE(generation)) {
				s->gen = READ_ONCE(generation);
				s->known = 0;
			}
			return s;
		}
	}
	return NULL;
}

static u32 since_copy(const struct pcpu *p)
{
	return min_t(u64, ktime_get_raw_fast_ns() - p->t_copy, U32_MAX);
}

static bool good(const u8 *frame, u32 len, const u8 *fcs)
{
	return crc32_le(crc32_le(~0, frame, len), fcs, ETH_FCS_LEN) == FCS_RESIDUE;
}

static bool changes(struct pcpu *p, const u8 *copy, const u8 *buf, u32 len)
{
	u64 start = ktime_get_raw_fast_ns();
	bool changed = false;

	while (p->wait_used + REPEAT_WATCH_NS <= WAIT_BUDGET_NS && look(buf, p->now, len)) {
		changed = memcmp(copy, p->now, len);
		if (changed || since_copy(p) >= REPEAT_WATCH_NS)
			break;
	}
	p->wait_used += ktime_get_raw_fast_ns() - start;
	return changed;
}

/* The copy does not match the FCS. Watch the buffer until it does. */
static void investigate(struct pcpu *p, const u8 *copy, const u8 *buf, u32 len,
			u32 tail_off, u32 t_first, struct slot *s)
{
	u32 end = len + ETH_FCS_LEN, class = PERSISTENT, t_bad = 0, t_good = 0, samples = 1, t, k;
	bool tail_ok;
	struct rec *r;
	int n;

	/* The first look covered only the tail. Would that have been enough? */
	memcpy(p->now, copy, tail_off);
	memcpy(p->now + tail_off, p->tail, end - tail_off);
	tail_ok = memcmp(p->now, copy, len) && good(p->now, len, p->now + len);

	for (k = 0; k < ARRAY_SIZE(reread_at); k++) {
		u64 start = ktime_get_raw_fast_ns();

		if (k && p->wait_used + reread_at[k] - min(since_copy(p), reread_at[k]) > WAIT_BUDGET_NS) {
			class = UNDECIDED;
			break;
		}
		while (since_copy(p) < reread_at[k])
			cpu_relax();
		t = since_copy(p);
		if (!look(buf, p->now, end)) {
			class = UNDECIDED;
			break;
		}
		samples++;
		if (good(p->now, len, p->now + len))
			t_good = since_copy(p);
		else
			t_bad = t;
		p->wait_used += ktime_get_raw_fast_ns() - start;
		if (t_good) {
			class = memcmp(p->now, copy, len) ? LATE : LATE_FCS;
			break;
		}
	}

	switch (class) {
	case LATE:	 p->late++; break;
	case LATE_FCS:	 p->late_fcs++; break;
	case PERSISTENT: p->persistent++; break;
	default:	 p->undecided++;
	}

	n = atomic_read(&nrec) < NREC ? atomic_inc_return(&nrec) - 1 : NREC;
	if (n >= NREC) {
		p->no_record++;
		return;
	}
	r = &recs[n];
	r->class = class;
	r->real_ns = ktime_get_real_fast_ns();
	r->dma = p->dma;
	r->t_copy = p->t_copy;
	r->cpu = smp_processor_id();
	r->len = len;
	r->gap_ns = min_t(u64, p->t_copy - p->t_last, U32_MAX);
	r->t_first_ns = t_first;
	r->t_bad_ns = t_bad;
	r->t_good_ns = t_good;
	r->samples = samples;
	r->tail_ok = tail_ok;
	memcpy(r->copy, copy, len);
	memcpy(r->now, p->now, len + ETH_FCS_LEN);
	if (s) {
		memcpy(r->prev, s->data, s->known);
		r->prev_len = s->known;
	}
	smp_store_release(&r->ready, 1);
}

/* The buffer now holds these bytes. Whatever lies behind them is unchanged. */
static void remember(struct slot *s, const u8 *frame, u32 len, const u8 *fcs)
{
	if (!s)
		return;
	memcpy(s->data, frame, len);
	memcpy(s->data + len, fcs, ETH_FCS_LEN);
	s->known = max(s->known, len + ETH_FCS_LEN);
}

static void check(struct pcpu *p, const struct sk_buff *skb, u32 len)
{
	const u8 *copy = skb_mac_header(skb), *buf = phys_to_virt(p->dma), *fcs;
	u32 end = len + ETH_FCS_LEN, t_first, off;
	struct slot *s = find_slot(p->dma);

	if (!s)
		p->no_slot++;

	/* buf is line-aligned and end > 0, so 0 <= off < end. */
	off = ALIGN_DOWN(end - 1, line);
	off -= min(off, (TAIL_LINES - 1) * line);
	if (!look(buf + off, p->tail, end - off)) {
		p->skip_shape++;
		if (s)
			s->known = 0;
		return;
	}
	t_first = since_copy(p);
	fcs = p->tail + len - off;

	p->frames++;
	if (good(copy, len, fcs)) {
		if (unlikely(!READ_ONCE(fcs_seen)))
			WRITE_ONCE(fcs_seen, true);
		/*
		 * A whole old frame has a valid FCS, too. Watch the buffer for
		 * a while when the frame equals the previous one in it.
		 */
		if (unlikely(s && s->known >= end && !memcmp(copy, s->data, len))) {
			p->repeat++;
			p->repeat_unwatched += p->wait_used + REPEAT_WATCH_NS > WAIT_BUDGET_NS;
			if (changes(p, copy, buf, len)) {
				investigate(p, copy, buf, len, off, t_first, s);
				remember(s, p->now, len, p->now + len);
				return;
			}
		}
		p->ok++;
		remember(s, copy, len, fcs);
		return;
	}
	if (!READ_ONCE(fcs_seen)) {
		if (++p->before_fcs >= NO_FCS_LIMIT)
			disarm("the NIC stores no valid FCS");
		return;
	}
	investigate(p, copy, buf, len, off, t_first, s);
	remember(s, p->now, len, p->now + len);
}

/* Hook B: the skb is what the driver delivers. The buffer is still ours. */
static void on_gro(void *data, const struct sk_buff *skb)
{
	struct pcpu *p = this_cpu_ptr(pc);
	struct slot *s;
	u64 start;
	u32 len;

	if (!p->pending || p->busy)
		return;
	p->pending = false;
	if (skb->dev != t_ndev || !READ_ONCE(armed))
		return;
	p->busy = true;
	barrier();

	start = ktime_get_raw_fast_ns();
	if (start - p->busy_start > BUSY_WINDOW_NS) {
		p->busy_start = start;
		p->busy_used = 0;
	}
	if (start - p->wait_start > WAIT_WINDOW_NS) {
		p->wait_start = start;
		p->wait_used = 0;
	}
	len = skb->len + ETH_HLEN;
	if (start - p->t_copy > PAIR_LIMIT_NS) {
		p->unpaired++;
	} else if ((skb->dev->features & (NETIF_F_RXFCS | NETIF_F_RXALL)) ||
	    skb_is_nonlinear(skb) || !skb_mac_header_was_set(skb) ||
	    skb_mac_header(skb) + ETH_HLEN != skb->data ||
	    (p->size != len && p->size != len + ETH_FCS_LEN) ||
	    len < ETH_ZLEN || len > MAXF - ETH_FCS_LEN || !IS_ALIGNED(p->dma, line) ||
	    offset_in_page(p->dma) + len + ETH_FCS_LEN > PAGE_SIZE ||
	    !pfn_is_map_memory(PHYS_PFN(p->dma))) {
		p->skip_shape++;
	} else if (len + ETH_FCS_LEN > ALIGN(p->size, line)) {
		p->skip_fcs_line++;	/* the driver has not synced that line */
	} else if (skb_vlan_tag_present(skb)) {
		p->skip_vlan++;		/* the FCS covers the tag that was removed */
	} else if (p->busy_used > BUSY_WINDOW_NS / 100 * max_busy_pct) {
		p->skip_busy++;
	} else {
		check(p, skb, len);
		goto out;
	}
	/* The buffer changed without us looking at it. */
	s = find_slot(p->dma);
	if (s)
		s->known = 0;
out:
	p->t_last = p->t_copy;
	start = ktime_get_raw_fast_ns() - start;
	p->busy_used += start;
	p->busy_ns += start;
	p->max_ns = max(p->max_ns, start);
	barrier();
	p->busy = false;
}

static struct ftrace_ops sync_ops = {
	.func	= on_sync,
	.flags	= FTRACE_OPS_FL_SAVE_REGS | FTRACE_OPS_FL_RECURSION,
};

/* Remove both hooks and wait until no CPU runs them. */
static void unhook(void)
{
	mutex_lock(&hook_lock);
	if (ftrace_on) {
		unregister_ftrace_function(&sync_ops);
		ftrace_on = false;
	}
	if (tp_on) {
		tracepoint_probe_unregister(gro_tp, on_gro, NULL);
		tp_on = false;
	}
	tracepoint_synchronize_unregister();
	mutex_unlock(&hook_lock);
}

static void stop_work_fn(struct work_struct *w)
{
	if (xchg(&armed, false))
		WRITE_ONCE(stop_reason, "time limit reached");
	unhook();
	pr_info("stopped: %s\n", READ_ONCE(stop_reason));
}

static int on_netdev(struct notifier_block *nb, unsigned long event, void *ptr)
{
	if (netdev_notifier_info_to_dev(ptr) != t_ndev)
		return NOTIFY_DONE;
	if (event == NETDEV_UNREGISTER)
		disarm("the interface was removed");
	else if (event == NETDEV_GOING_DOWN || event == NETDEV_DOWN ||
		 event == NETDEV_CHANGEMTU || event == NETDEV_CHANGE || event == NETDEV_FEAT_CHANGE)
		WRITE_ONCE(generation, READ_ONCE(generation) + 1);
	return NOTIFY_DONE;
}

static struct notifier_block netdev_nb = { .notifier_call = on_netdev };

/* Do nothing more once the system goes down. The hooks stay, but return at once. */
static int on_reboot(struct notifier_block *nb, unsigned long event, void *ptr)
{
	WRITE_ONCE(armed, false);
	return NOTIFY_DONE;
}

static struct notifier_block reboot_nb = { .notifier_call = on_reboot, .priority = INT_MAX };

static int stats_show(struct seq_file *m, void *v)
{
	int cpu;

	seq_printf(m, "state: %s\nfcs_seen: %d\nrecords: %d\n", READ_ONCE(stop_reason),
		   READ_ONCE(fcs_seen), min(atomic_read(&nrec), NREC));
#define X(n) {									\
		u64 sum = 0;							\
		for_each_possible_cpu(cpu) {					\
			u64 val = READ_ONCE(per_cpu_ptr(pc, cpu)->n);		\
			sum = strcmp(#n, "max_ns") ? sum + val : max(sum, val);	\
		}								\
		seq_printf(m, #n ": %llu\n", sum);				\
	}
	COUNTERS(X)
#undef X
	for_each_possible_cpu(cpu) {
		const struct pcpu *p = per_cpu_ptr(pc, cpu);

		if (p->frames)
			seq_printf(m, "cpu%d: frames %llu late %llu late_fcs %llu persistent %llu\n",
				   cpu, p->frames, p->late, p->late_fcs, p->persistent);
	}
	return 0;
}
DEFINE_SHOW_ATTRIBUTE(stats);

static void match_tp(struct tracepoint *tp, void *priv)
{
	if (!strcmp(tp->name, "napi_gro_receive_entry"))
		gro_tp = tp;
}

/* Under RTNL, so the interface cannot go away before the hooks are armed. */
static int __init find_target(void)
{
	struct net_device *ndev = __dev_get_by_name(&init_net, ifname);
	struct device *dev;

	if (!ndev)
		return -ENODEV;
	dev = ndev->dev.parent;
	/* The hooks rely on DMA address == physical address, as the driver does. */
	if (!dev || device_iommu_mapped(dev) || dev->dma_range_map ||
	    !dev->driver || !dev->driver->owner)
		return -EOPNOTSUPP;
	t_text = (unsigned long)dev->driver->owner->core_layout.base;
	t_text_size = dev->driver->owner->core_layout.text_size;
	t_dev = dev;
	t_ndev = ndev;
	return 0;
}

static void free_all(void)
{
	free_percpu(pc);
	vfree(slots);
	vfree(recs);
}

static int __init observer_init(void)
{
	int rc;

	if (!ifname || !seconds || !max_busy_pct || max_busy_pct > 50)
		return -EINVAL;
	line = 4 << ((read_cpuid_cachetype() >> 16) & 0xf);	/* DminLine, as the DMA API */
	if (line * TAIL_LINES > TAIL_MAX)
		return -EOPNOTSUPP;
	for_each_kernel_tracepoint(match_tp, NULL);
	if (!gro_tp)
		return -ENOENT;

	pc = alloc_percpu(struct pcpu);
	slots = vzalloc(sizeof(*slots) << SLOT_BITS);
	recs = vzalloc(array_size(NREC, sizeof(*recs)));
	rc = -ENOMEM;
	if (!pc || !slots || !recs)
		goto err_free;

	rc = register_netdevice_notifier(&netdev_nb);
	if (rc)
		goto err_free;
	rc = register_reboot_notifier(&reboot_nb);
	if (rc)
		goto err_notifier;
	rc = ftrace_set_filter(&sync_ops, "dma_sync_single_for_device",
			       strlen("dma_sync_single_for_device"), 1);
	if (rc)
		goto err_reboot;

	rtnl_lock();
	rc = find_target();
	if (rc)
		goto err_unlock;
	rc = tracepoint_probe_register(gro_tp, on_gro, NULL);
	if (rc)
		goto err_unlock;
	tp_on = true;
	rc = register_ftrace_function(&sync_ops);
	if (rc)
		goto err_unlock;
	ftrace_on = true;

	dir = debugfs_create_dir(KBUILD_MODNAME, NULL);
	debugfs_create_file("stats", 0400, dir, NULL, &stats_fops);
	blob.data = recs;
	blob.size = array_size(NREC, sizeof(*recs));
	debugfs_create_blob("events", 0400, dir, &blob);
	schedule_delayed_work(&stop_work, min_t(u64, (u64)seconds * HZ, MAX_JIFFY_OFFSET));
	WRITE_ONCE(armed, true);	/* both hooks did nothing until now */
	rtnl_unlock();
	pr_info("observing %s for %u s\n", ifname, seconds);
	return 0;

err_unlock:
	rtnl_unlock();
	unhook();
	ftrace_free_filter(&sync_ops);
err_reboot:
	unregister_reboot_notifier(&reboot_nb);
err_notifier:
	unregister_netdevice_notifier(&netdev_nb);
	cancel_delayed_work_sync(&stop_work);
err_free:
	free_all();
	return rc;
}

static void __exit observer_exit(void)
{
	WRITE_ONCE(armed, false);
	unhook();
	unregister_reboot_notifier(&reboot_nb);
	unregister_netdevice_notifier(&netdev_nb);
	cancel_delayed_work_sync(&stop_work);
	debugfs_remove_recursive(dir);
	ftrace_free_filter(&sync_ops);
	free_all();
	pr_info("unloaded\n");
}

module_init(observer_init);
module_exit(observer_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Passive check of received frames against their DMA buffers (homelab#385)");
