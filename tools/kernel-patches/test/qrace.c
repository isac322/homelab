// SPDX-License-Identifier: GPL-2.0
/*
 * qrace: does net_tx_action() lose the run of a qdisc? See run.sh.
 *
 * A netdev without hardware and pinned threads that meet once per round. A
 * and B change the qdisc and the TX queue only through unmodified kernel code,
 * by the ordinary driver API.
 *
 * Qdisc with a lock: one frame waits, the TX queue is stopped.
 *   CPU A: __netif_schedule(), then its NET_TX softirq: net_tx_action()
 *   CPU B: netif_tx_wake_queue(), as a TX completion does
 *   CPU C: takes the cache line of q->state all the time, so that the clear of
 *          SCHED gets visible late
 * Qdisc without a lock (pfifo_fast): two frames, the TX queue is on.
 *   CPU A: the same
 *   CPU B: dev_queue_xmit() owns the qdisc, sends one frame, which uses up
 *          net.core.dev_weight=1, leaves with MISSED set and calls
 *          __netif_schedule()
 *
 * A random delay and a controller keep A and B at the edge where either of
 * them may send the last frame. The run is lost if a frame still waits, the TX
 * queue is on, SCHED is clear and nobody owns the qdisc, all of it for DEAD_NS.
 * __netif_schedule() must then send the frame at once.
 */
#include <linux/module.h>
#include <linux/kthread.h>
#include <linux/netdevice.h>
#include <linux/if_arp.h>
#include <linux/random.h>
#include <linux/delay.h>
#include <net/pkt_sched.h>
#include <net/sch_generic.h>

#define DEAD_NS		(20 * NSEC_PER_MSEC)
#define KICK_NS		(100 * NSEC_PER_MSEC)
#define JITTER		64	/* a power of 2 */

enum { CPU_A = 1, CPU_B, CPU_C };

static uint secs = 10;
module_param(secs, uint, 0444);

static struct net_device *dev;
static struct netdev_queue *txq;
static struct Qdisc *q;
static bool nolock;

static u32 go ____cacheline_aligned_in_smp;	/* B -> A: the round is prepared */
static u32 armed ____cacheline_aligned_in_smp;	/* A -> B: SCHED is set */
static u32 fire ____cacheline_aligned_in_smp;	/* B -> A: now */
static u32 done ____cacheline_aligned_in_smp;	/* A -> B: left the softirq */
static u32 sent ____cacheline_aligned_in_smp;	/* frames that reached the driver */
static int sent_cpu;
static u32 fire_at, delay_b;
static int off;		/* > 0: A waits longer, < 0: B waits longer */

static u32 rounds, lost, by_a, by_b, errors;
static bool stuck;

static __always_inline void spin(u32 n)
{
	while (n--)
		asm volatile("nop");
}

static netdev_tx_t qr_xmit(struct sk_buff *skb, struct net_device *d)
{
	dev_consume_skb_any(skb);
	if (!nolock)
		netif_tx_stop_queue(txq);	/* a ring of one frame */
	sent_cpu = smp_processor_id();
	smp_store_release(&sent, sent + 1);
	if (nolock && sent == fire_at) {
		smp_store_release(&fire, go);
		spin(delay_b);
	}
	return NETDEV_TX_OK;
}

static int qr_open(struct net_device *d) { return 0; }

static const struct net_device_ops qr_ops = {
	.ndo_open	= qr_open,
	.ndo_stop	= qr_open,
	.ndo_start_xmit	= qr_xmit,
};

static void qr_setup(struct net_device *d)
{
	d->netdev_ops = &qr_ops;
	d->type = ARPHRD_VOID;
	d->flags = IFF_NOARP;
	d->mtu = 1500;
	d->tx_queue_len = 1000;
	d->watchdog_timeo = 1000 * HZ;
}

static void push(void)
{
	struct sk_buff *skb = alloc_skb(128, GFP_KERNEL);

	if (!skb) {
		errors++;
		return;
	}
	skb_put_zero(skb, 60);
	skb_reset_mac_header(skb);
	skb_reset_network_header(skb);
	skb->protocol = htons(ETH_P_802_3);
	skb->dev = dev;
	if (dev_queue_xmit(skb))
		errors++;
}

static int a_fn(void *x)
{
	u32 r = 0, n, delay;

	while (!kthread_should_stop()) {
		n = smp_load_acquire(&go);
		if (n == r) {
			cpu_relax();
			cond_resched();
			continue;
		}
		r = n;
		delay = max(off, 0) + get_random_u32() % JITTER;
		local_bh_disable();
		__netif_schedule(q);
		smp_store_release(&armed, r);
		while (smp_load_acquire(&fire) != r)	/* B always fires */
			cpu_relax();
		spin(delay);
		local_bh_enable();	/* net_tx_action() */
		smp_store_release(&done, r);
		cond_resched();
	}
	return 0;
}

static int c_fn(void *x)
{
	int i;

	while (!kthread_should_stop()) {
		for (i = 0; i < 2000; i++)
			atomic_long_or(0, (atomic_long_t *)&q->state);
		cond_resched();
	}
	return 0;
}

/* The TX queue is on, but nobody runs the qdisc and nobody will. */
static bool dead(void)
{
	return !READ_ONCE(txq->state) && !test_bit(__QDISC_STATE_SCHED, &q->state) &&
	       !qdisc_is_running(q);
}

/* Wait until the driver has got frame number "to". False if the run was lost. */
static bool arrived(u32 to)
{
	u64 since = 0, now;
	bool ok = true;
	u32 n;

	while ((n = smp_load_acquire(&sent)) != to) {
		if (!dead()) {
			since = 0;
			cond_resched();
			continue;
		}
		now = ktime_get_mono_fast_ns();
		if (!since)
			since = now;
		if (now - since < DEAD_NS) {
			cpu_relax();
			continue;
		}
		ok = false;
		local_bh_disable();
		__netif_schedule(q);
		local_bh_enable();
		now = ktime_get_mono_fast_ns();
		while (smp_load_acquire(&sent) == n) {
			if (ktime_get_mono_fast_ns() - now > KICK_NS) {
				stuck = true;
				return false;
			}
			cond_resched();
		}
		lost++;
		since = 0;
	}
	return ok;
}

static void one_round(void)
{
	u32 r = go + 1, to = sent + 1 + nolock;
	int o = off;

	if (nolock)
		netif_tx_stop_queue(txq);
	push();
	delay_b = max(-o, 0) + get_random_u32() % JITTER;
	if (nolock) {
		netif_tx_start_queue(txq);
		fire_at = sent + 1;
	}
	smp_store_release(&go, r);
	while (smp_load_acquire(&armed) != r)
		cpu_relax();
	if (nolock) {
		push();
		if (fire != r) {	/* B did not get the qdisc */
			errors++;
			smp_store_release(&fire, r);
		}
	} else {
		local_bh_disable();
		smp_store_release(&fire, r);
		spin(delay_b);
		netif_tx_wake_queue(txq);
		local_bh_enable();
	}
	while (smp_load_acquire(&done) != r)
		cpu_relax();
	if (arrived(to)) {
		if (sent_cpu == CPU_A) {	/* A was late */
			by_a++;
			WRITE_ONCE(off, o - 1);
		} else if (sent_cpu == CPU_B) {	/* A was early */
			by_b++;
			WRITE_ONCE(off, o + 1);
		} else {
			errors++;
		}
	}
	while (test_bit(__QDISC_STATE_SCHED, &q->state) || qdisc_is_running(q))
		cond_resched();
	rounds++;
}

static int b_fn(void *x)
{
	while (!kthread_should_stop()) {
		if (stuck)
			msleep(1);
		else
			one_round();
		cond_resched();
	}
	return 0;
}

static struct task_struct *run_on(int (*fn)(void *), int cpu)
{
	struct task_struct *t = kthread_create(fn, NULL, "qrace/%d", cpu);

	if (!IS_ERR(t)) {
		kthread_bind(t, cpu);
		wake_up_process(t);
	}
	return t;
}

static int __init qr_init(void)
{
	struct task_struct *a, *b, *c = NULL;
	int err;

	dev = alloc_netdev(0, "qrace%d", NET_NAME_UNKNOWN, qr_setup);
	if (!dev)
		return -ENOMEM;
	err = register_netdev(dev);
	if (err)
		goto free;
	rtnl_lock();
	err = dev_open(dev, NULL);
	txq = netdev_get_tx_queue(dev, 0);
	q = rtnl_dereference(txq->qdisc);
	rtnl_unlock();
	if (err)
		goto unregister;
	nolock = q->flags & TCQ_F_NOLOCK;
	if (!nolock)
		netif_tx_stop_queue(txq);

	a = run_on(a_fn, CPU_A);
	if (!nolock)
		c = run_on(c_fn, CPU_C);
	b = IS_ERR(a) || IS_ERR(c) ? ERR_PTR(-ENOMEM) : run_on(b_fn, CPU_B);
	if (!IS_ERR(b)) {
		while (secs--)
			msleep(1000);	/* one long sleep looks like a hung task */
		kthread_stop(b);	/* first: it ends its round with A */
		pr_info("qrace: qdisc=%s rounds=%u lost=%u by_a=%u by_b=%u errors=%u stuck=%d\n",
			q->ops->id, rounds, lost, by_a, by_b, errors, stuck);
	}
	if (!IS_ERR_OR_NULL(c))
		kthread_stop(c);
	if (!IS_ERR(a))
		kthread_stop(a);
unregister:
	unregister_netdev(dev);
free:
	free_netdev(dev);
	return err ?: -EAGAIN;	/* nothing to unload: the result is in the log */
}
module_init(qr_init);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("lost qdisc run in net_tx_action()");
