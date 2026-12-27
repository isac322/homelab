// Runs the real link, reset, MTU, TX and polling code against a model of the RTL8125B.
// Only for a throwaway arm64 VM with at least 4 CPUs: see run.sh. harness.c tests the
// received bytes, this file tests the rings.
//
// One case per module load, "insmod r8125.ko test=L1", and one result line in the log.
// The driver has no test hooks. Macros replace its register accesses and some kernel
// functions, so a case can run "the other CPU" at an exact point of the driver.
#include <linux/module.h>
#include <linux/pci.h>
#include <linux/etherdevice.h>
#include <linux/interrupt.h>
#include <linux/rtnetlink.h>
#include <linux/delay.h>
#include <linux/crc32.h>
#include <linux/dma-direct.h>
#include <linux/platform_device.h>
#include <linux/kthread.h>
#include <linux/vmalloc.h>
#include <linux/if_arp.h>
#include <net/sch_generic.h>
#if !defined(CONFIG_NET_POLL_CONTROLLER) || !defined(CONFIG_BQL)
#error "rings.c needs a kernel with CONFIG_NET_POLL_CONTROLLER and CONFIG_BQL"
#endif

/* Points in the driver where a case can step in. */
enum point { P_ALLOC, P_CLOSE_PTR, P_RESTART, P_STOP, P_STOPPED, P_CARRIER_OFF, P_MASKED, P_RESET, P_UNMASK, P_PHY_READ, POINTS };
static void at(enum point p);
static bool no_memory; /* the page allocator fails */
static u32 h_read(const volatile void __iomem *addr, u32 size);
static void h_write(u32 v, volatile void __iomem *addr, u32 size);
static dma_addr_t h_mapped(struct page *page, dma_addr_t addr);
static void h_free_pages(struct page *page, u32 order);
static void h_napi_enable(struct napi_struct *n);
static void h_napi_disable(struct napi_struct *n);
static void h_restart(struct netdev_queue *txq, bool wake);
static void h_stop(struct netdev_queue *txq);
static int h_request_irq(u32 v, irq_handler_t fn, void *arg);
static void h_synchronize_irq(u32 v);

#undef readb
#undef readw
#undef readl
#undef writeb
#undef writew
#undef writel
#define readb(a) ((u8)h_read(a, 1))
#define readw(a) ((u16)h_read(a, 2))
#define readl(a) h_read(a, 4)
#define writeb(v, a) h_write(v, a, 1)
#define writew(v, a) h_write(v, a, 2)
#define writel(v, a) h_write(v, a, 4)
#define napi_alloc_skb(n, l) ({ at(P_ALLOC); napi_alloc_skb(n, l); })
#define dev_alloc_pages(o) (no_memory ? NULL : dev_alloc_pages(o))
#define dma_map_page_attrs(d, p, ...) h_mapped(p, dma_map_page_attrs(d, p, __VA_ARGS__))
#define __free_pages(p, o) h_free_pages(p, o)
#define napi_enable(n) h_napi_enable(n)
#define napi_disable(n) h_napi_disable(n)
#define netif_tx_start_queue(q) h_restart(q, false)
#define netif_tx_wake_queue(q) h_restart(q, true)
#define netif_tx_stop_queue(q) h_stop(q)
#define netif_carrier_off(d) do { netif_carrier_off(d); at(P_CARRIER_OFF); } while (0)
#define netif_get_num_default_rss_queues() 4 /* as on rock5bp */
#define pci_request_irq(pdev, v, fn, thread, arg, ...) h_request_irq(v, fn, arg)
#define pci_free_irq(pdev, v, arg) h_request_irq(v, NULL, NULL)
#define pci_irq_vector(pdev, v) ((int)(v) + 1)
#define synchronize_irq(irq) h_synchronize_irq((irq) - 1)
#define disable_irq(irq) do { } while (0)
#define enable_irq(irq) do { } while (0)
#define pci_set_master(pdev) do { } while (0)
#define pci_clear_master(pdev) do { } while (0)
#undef module_init
#undef module_exit
#define module_init(x)
#define module_exit(x)
#include "r8125_real.c"
#undef module_init
#undef module_exit
#define module_init(fn) int init_module(void) __attribute__((alias(#fn)));
#define module_exit(fn) void cleanup_module(void) __attribute__((alias(#fn)));
#undef __free_pages
#undef napi_enable
#undef napi_disable
#undef netif_tx_start_queue
#undef netif_tx_wake_queue
#undef netif_tx_stop_queue
#undef netif_carrier_off

#define RXQ 4
#define TXQ 2
#define LINK_VEC 21
#define TX_VEC(q) ((q) ? 18 : 16)
#define PROTO 0x88B5
#define TX_MAX (1u << 22) /* frames per queue and case */
#define TX_SENT 0x80 /* the NIC has sent it; the low bits count how often the skb was freed */
#define RX_JUNK cpu_to_le64(0xdead0000dead0000ull)
#define ALL UINT_MAX

static char *test = ""; module_param(test, charp, 0444);
static struct net_device *fdev;
static struct rtl8125_private *ftp;
static struct platform_device *pdev;
static struct pci_dev *pci;
static struct {
	spinlock_t lock; /* one register write or one frame at a time */
	u32 imr, isr;
	u8 cmd; /* CmdTxEnb | CmdRxEnb: on */
	bool link;
	u16 phy[0x8000], mac[0x8000];
	u32 rx_pos[RXQ], rx_seq[RXQ];
	struct { u16 pos, tail; } tx[TXQ]; /* pos is the hardware close pointer */
	u32 tx_next[TXQ], tx_done[TXQ]; /* the next frame number; how many frames were sent */
} nic;
static dma_addr_t snap[RXQ][NUM_RX_DESC]; /* the buffers after open */
static u32 rx_ok[RXQ], rx_next[RXQ], tx_sent[TXQ];
static u8 *tx_log[TXQ];
static atomic_t tx_freed[TXQ], tx_unsent[TXQ], rx_pages, polls;
static atomic_t irqs[32]; /* messages that are on the way or in the handler */
static unsigned long irqs_pending, polled; /* bit per vector */
static irq_handler_t irq_fn[32];
static void *irq_arg[32];
static call_single_data_t irq_csd[32];
static bool napi_off[32], rebuilding, torn_down, broken, nic_rx_on;
static u32 resets, dirty_resets, phy_reads, napi_enables, empty_polls, stops, link_irqs;
static void (*step[POINTS])(void);
static DEFINE_PER_CPU(bool, in_poll);
static int (*real_poll[32])(struct napi_struct *, int);
static struct task_struct *threads[1 + TXQ]; /* the NIC and the senders */
static char why[600], note[80];
static DEFINE_SPINLOCK(why_lock);

/* CPUs: 0 and 1 poll, 2 runs the case, 3 is the NIC. */
#define CASE_CPU 2
#define NIC_CPU 3
static u32 irq_cpu(u32 v) { return v == LINK_VEC ? CASE_CPU : v == 18 ? 1 : v & 1; }

static __printf(1, 2) void bad(const char *fmt, ...)
{
	char s[160];
	unsigned long fl;
	va_list ap;
	va_start(ap, fmt); vsnprintf(s, sizeof(s), fmt, ap); va_end(ap);
	spin_lock_irqsave(&why_lock, fl);
	if (!strstr(why, s)) { if (why[0]) strlcat(why, "; ", sizeof(why)); strlcat(why, s, sizeof(why)); }
	spin_unlock_irqrestore(&why_lock, fl);
}
static bool failed(void) { return READ_ONCE(why[0]); }
#define CHECK(cond, ...) ({ bool ok_ = (cond); if (!ok_) bad(__VA_ARGS__); ok_; })
#define WAIT(cond, ms) ({ \
	u64 end_ = ktime_get_mono_fast_ns() + (ms) * 1000000ull; \
	bool ok_; \
	while (!(ok_ = (cond)) && ktime_get_mono_fast_ns() < end_) { \
		if (in_atomic() || irqs_disabled()) cpu_relax(); else usleep_range(20, 50); \
	} \
	ok_ || (cond); })

/* Each step runs once. */
static void at(enum point p)
{
	void (*fn)(void) = READ_ONCE(step[p]) ? xchg(&step[p], NULL) : NULL;
	if (fn) fn();
}

/* ---- The NIC ---- */
static u8 pat(u32 id, u32 i) { return (u8)((id * 2654435761u >> 13) + i * 31 + (i >> 5) * (id | 1)); }
static u32 rx_len(u32 seq) { return 60 + seq * 37 % 1455; }
static bool is_rx_page(u64 addr) { return pfn_valid(PHYS_PFN(addr)) && page_private(pfn_to_page(PHYS_PFN(addr))) == (ulong)&nic; }

static dma_addr_t h_mapped(struct page *page, dma_addr_t addr)
{
	set_page_private(page, (ulong)&nic);
	atomic_inc(&rx_pages);
	return addr;
}
static void h_free_pages(struct page *page, u32 order)
{
	unsigned long fl;
	spin_lock_irqsave(&nic.lock, fl); /* the NIC does not write to a freed buffer, it reports it */
	set_page_private(page, 0);
	spin_unlock_irqrestore(&nic.lock, fl);
	atomic_dec(&rx_pages);
	__free_pages(page, order);
}

/* An MSI-X message: a real hard interrupt on the CPU of the vector. */
static void irq_run(void *info)
{
	u32 v = (long)info;
	link_irqs += v == LINK_VEC;
	clear_bit(v, &irqs_pending);
	if (irq_fn[v]) irq_fn[v](v + 1, irq_arg[v]);
	atomic_dec_return_release(&irqs[v]);
}
static void irq_raise(ulong vecs)
{
	u32 v;
	for_each_set_bit(v, &vecs, 32) {
		atomic_inc(&irqs[v]);
		if (test_and_set_bit(v, &irqs_pending)) atomic_dec(&irqs[v]);
		else smp_call_function_single_async(irq_cpu(v), &irq_csd[v]);
	}
}
static int h_request_irq(u32 v, irq_handler_t fn, void *arg) { irq_arg[v] = arg; WRITE_ONCE(irq_fn[v], fn); return 0; }
/* Like the real one it never returns too early: what the handler uses is freed next. */
static void h_synchronize_irq(u32 v) { while (!CHECK(WAIT(!atomic_read_acquire(&irqs[v]), 1000), "vector %u: the handler does not end", v)) ; }

/* Latch an event. The message goes out now, or when the driver unmasks the vector. */
static void nic_irq(u32 v)
{
	unsigned long fl;
	u32 fire;
	spin_lock_irqsave(&nic.lock, fl);
	nic.isr |= BIT(v);
	fire = nic.isr & nic.imr & BIT(v);
	spin_unlock_irqrestore(&nic.lock, fl);
	irq_raise(fire);
}
static void phy(bool up) { WRITE_ONCE(nic.link, up); nic_irq(LINK_VEC); }

static struct RxDescV3 *rx_desc(u32 q, u32 i) { return (struct RxDescV3 *)ftp->rx_ring[q].RxDescArray + i; }
/* Receive one frame. As on the chip, the write-back of a V3 descriptor destroys its address. */
static bool nic_rx(u32 q)
{
	struct RxDescV3 *d;
	unsigned long fl;
	u32 i, st, len, id;
	u64 addr;
	u8 *b;
	bool ok = false;
	spin_lock_irqsave(&nic.lock, fl);
	i = nic.rx_pos[q] % NUM_RX_DESC;
	d = rx_desc(q, i);
	if (!(nic.cmd & CmdRxEnb) || !((st = le32_to_cpu(READ_ONCE(d->RxDescNormalDDWord4.opts1))) & DescOwn)) goto out;
	dma_rmb();
	addr = le64_to_cpu(d->addr);
	if (!CHECK(is_rx_page(addr), "RX queue %u: the NIC got the address of no buffer", q) ||
	    !CHECK(!!(st & RingEnd) == (i == NUM_RX_DESC - 1), "RX queue %u: RingEnd is wrong", q)) { nic.cmd = 0; goto out; }
	id = q << 28 | nic.rx_seq[q]; len = rx_len(nic.rx_seq[q]++);
	b = phys_to_virt(addr);
	memcpy(b, fdev->dev_addr, 6); memset(b + 6, 2, 6);
	put_unaligned_be16(PROTO, b + 12); put_unaligned_be32(id, b + 14);
	for (i = 18; i < len; i++) b[i] = pat(id, i);
	put_unaligned_le32(~crc32_le(~0, b, len), b + len);
	d->addr = RX_JUNK;
	d->RxDescNormalDDWord4.opts2 = 0;
	dma_wmb();
	WRITE_ONCE(d->RxDescNormalDDWord4.opts1, cpu_to_le32((len + 4) | FirstFrag_V3 | LastFrag_V3 | (st & RingEnd)));
	nic.rx_pos[q]++;
	ok = true;
out:
	spin_unlock_irqrestore(&nic.lock, fl);
	return ok;
}

/* Send one frame. Its descriptors and its payload must be right. */
static bool nic_tx_frame(u32 q)
{
	u32 st, len, k, id = 0, off = 0, seq;
	u16 pos = nic.tx[q].pos;
	do {
		u32 i = pos % NUM_TX_DESC;
		struct TxDesc *d = &ftp->tx_ring[q].TxDescArray[i];
		u64 addr;
		u8 *b;
		st = le32_to_cpu(READ_ONCE(d->opts1));
		dma_rmb();
		addr = le64_to_cpu(d->addr); len = st & 0xffff;
		if (pos == nic.tx[q].tail || !(st & DescOwn) || !(st & FirstFrag) != !!off || !(st & RingEnd) != (i != NUM_TX_DESC - 1) ||
		    !len || !pfn_valid(PHYS_PFN(addr))) {
			bad("TX queue %u: descriptor %u is wrong: opts1 %08x", q, i, st);
			return false;
		}
		b = phys_to_virt(addr);
		if (!off) id = get_unaligned_be32(b + 14);
		for (k = off ? 0 : 18; k < len && b[k] == pat(id, off + k); k++) ;
		if (k < len) { bad("TX queue %u: a frame is damaged", q); return false; }
		off += len; pos++;
	} while (!(st & LastFrag));
	seq = id & 0xfffffff;
	if (id >> 28 != q || seq < nic.tx_next[q] || seq >= READ_ONCE(tx_sent[q])) { bad("TX queue %u: frame %u after %u", q, seq, nic.tx_next[q]); return false; }
	nic.tx_next[q] = seq + 1;
	tx_log[q][seq] |= TX_SENT;
	smp_store_release(&nic.tx[q].pos, pos);
	return true;
}
static u32 nic_tx(u32 q, u32 max)
{
	unsigned long fl;
	u32 n = 0;
	for (; n < max; n++) {
		bool go;
		spin_lock_irqsave(&nic.lock, fl);
		go = (nic.cmd & CmdTxEnb) && nic.tx[q].pos != nic.tx[q].tail;
		if (go && !nic_tx_frame(q)) { nic.cmd = 0; go = false; }
		if (go) WRITE_ONCE(nic.tx_done[q], nic.tx_done[q] + 1);
		spin_unlock_irqrestore(&nic.lock, fl);
		if (!go) break;
	}
	return n;
}
/* The NIC sends up to n frames. If it had any, it interrupts once. */
static u32 complete_tx(u32 q, u32 n) { n = nic_tx(q, n); if (n) nic_irq(TX_VEC(q)); return n; }
static int nic_run(void *unused)
{
	while (!kthread_should_stop()) {
		u32 q, n = 0;
		for (q = 0; q < RXQ && nic_rx_on; q++) if (nic_rx(q)) { nic_irq(q); n++; }
		for (q = 0; q < TXQ; q++) n += complete_tx(q, 16);
		if (n) cond_resched(); else usleep_range(10, 20);
	}
	return 0;
}

static bool rings_used(void)
{
	u32 q, n = 0;
	for (q = 0; q < RXQ; q++) n |= ftp->rx_ring[q].cur_rx;
	for (q = 0; q < TXQ; q++) n |= ftp->tx_ring[q].cur_tx | ftp->tx_ring[q].dirty_tx | ftp->tx_ring[q].BeginHwDesCloPtr;
	return n;
}
static bool holding; /* a poll is held, or was until the teardown came */
static u32 held_at; /* resets at that time */
static void nic_reset(void)
{
	unsigned long fl;
	spin_lock_irqsave(&nic.lock, fl);
	nic.cmd = 0;
	memset(nic.tx, 0, sizeof(nic.tx)); memset(nic.rx_pos, 0, sizeof(nic.rx_pos));
	spin_unlock_irqrestore(&nic.lock, fl);
	dirty_resets += !napi_off[0] && rings_used();
	WRITE_ONCE(resets, resets + 1);
	WRITE_ONCE(rebuilding, true);
	smp_mb(); /* pairs with h_poll: one of the two sees the other */
	if (atomic_read(&polls)) {
		bad("chip reset while a poll was running");
		/* The rings go away under the poll now. Unless a case wants to see the damage, save the VM. */
		if (!holding) { WRITE_ONCE(broken, true); WAIT(!atomic_read(&polls), 1000); }
	}
	at(P_RESET);
}

static u32 h_read(const volatile void __iomem *addr, u32 size)
{
	const u8 *reg = (const u8 __force *)addr;
	u32 off = reg - (u8 __force *)ftp->mmio_addr, v = 0;
	if (off == HW_CLO_PTR0_8125 || off == HW_CLO_PTR0_8125 + 4) {
		v = smp_load_acquire(&nic.tx[(off - HW_CLO_PTR0_8125) / 4].pos);
		at(P_CLOSE_PTR);
		return v;
	}
	memcpy(&v, reg, size);
	if (off == PHYstatus) { v = READ_ONCE(nic.link) ? LinkStatus | _1000bpsF | FullDup : 0; phy_reads += size == 2; }
	if (off == MCUCmd_reg) v |= Txfifo_empty | Rxfifo_empty;
	if (off == MCUCmd_reg - 1) v |= BIT(9); /* the shared FIFO is ready */
	if (off == RxTxFifo) v |= BIT(0) | BIT(1) | BIT(8);
	return v;
}
static void h_write(u32 v, volatile void __iomem *addr, u32 size)
{
	u8 *reg = (u8 __force *)addr;
	u32 off = reg - (u8 __force *)ftp->mmio_addr, i = v >> 16 & 0x7fff, fire = 0;
	unsigned long fl;
	bool write = v & OCPR_Flag;
	dma_wmb(); /* as the real one */
	if (off == ChipCmd && v & CmdReset) nic_reset();
	if (off == PHYOCP && !write && nic.cmd) at(P_PHY_READ);
	if (off == IMR_V2_SET_REG_8125 && v == BIT(0)) at(P_UNMASK);
	if (off == IMR_V2_SET_REG_8125 || (off == IMR0_8125 && v)) WRITE_ONCE(rebuilding, false);
	if (off == IMR_V2_SET_REG_8125 && v == BIT(LINK_VEC) && resets != held_at) WRITE_ONCE(torn_down, true);
	spin_lock_irqsave(&nic.lock, fl);
	switch (off) {
	case ChipCmd: nic.cmd = v &= ~(CmdReset | StopReq); break; /* done at once */
	case PHYOCP:
		if (write) nic.phy[i] = i == 0xA400 / 2 ? v & ~BMCR_RESET : v;
		else v = i == 0xA420 / 2 ? 3 : i == 0xB800 / 2 ? (nic.phy[0xB820 / 2] & BIT(4)) << 2 : nic.phy[i];
		v = write ? v & ~OCPR_Flag : v | OCPR_Flag; /* the flag flips when the access is done */
		break;
	case EPHYAR: case CSIAR: v ^= OCPR_Flag; break;
	case MACOCP: if (write) nic.mac[i] = v; else v = nic.mac[i]; break;
	case ISR0_8125: v = readl_relaxed(addr) & ~v; break;
	case IMR_V2_SET_REG_8125: nic.imr |= v; fire = nic.isr & v; break;
	case IMR_V2_CLEAR_REG_8125: nic.imr &= ~v; break;
	case ISR_V2_8125: nic.isr &= ~v; break;
	case SW_TAIL_PTR0_8125: case SW_TAIL_PTR0_8125 + 4: nic.tx[(off - SW_TAIL_PTR0_8125) / 4].tail = v; break;
	}
	memcpy(reg, &v, size);
	spin_unlock_irqrestore(&nic.lock, fl);
	irq_raise(fire);
	if (off == IMR_V2_CLEAR_REG_8125 && v == ALL) at(P_MASKED);
}

/* ---- Around the driver ---- */
static u64 quiesce_ns; /* the driver began to wait for a poll that is on hold */
static bool held, released;
static bool timer_cancelled; /* the timer of NAPI 0 was pending when the driver stopped it */
static void h_napi_enable(struct napi_struct *n)
{
	u32 v = n - ftp->napi;
	if (!CHECK(napi_off[v], "napi_enable() of an enabled NAPI: kernel BUG")) return;
	if (!v) { napi_enables++; WRITE_ONCE(rebuilding, false); }
	napi_off[v] = false;
	napi_enable(n);
}
static void h_napi_disable(struct napi_struct *n)
{
	u32 v = n - ftp->napi;
	if (!CHECK(!napi_off[v], "napi_disable() of a disabled NAPI: hangs for ever")) return;
	if (held && !quiesce_ns) WRITE_ONCE(quiesce_ns, ktime_get_mono_fast_ns());
	if (!v) timer_cancelled = hrtimer_active(&n->timer);
	napi_disable(n);
	napi_off[v] = true;
}
static int h_poll(struct napi_struct *n, int budget)
{
	u32 v = n - ftp->napi;
	bool no_ring = ftp->irq_nvecs > 1 && v >= RXQ && v < 16;
	int done;
	atomic_inc(&polls);
	smp_mb(); /* pairs with nic_reset */
	set_bit(v, &polled);
	if (READ_ONCE(rebuilding)) bad("a poll started while the rings were rebuilt");
	/* rtl8125_poll_msix_rx() would take what lies behind rx_ring[3] for a ring, and crash. */
	if (no_ring) bad("a poll of a vector without a ring");
	if (no_ring || READ_ONCE(broken)) { napi_complete(n); atomic_dec(&polls); return 0; }
	__this_cpu_write(in_poll, true);
	done = real_poll[v](n, budget);
	__this_cpu_write(in_poll, false);
	if (!done && !v) empty_polls++;
	smp_mb__before_atomic();
	atomic_dec(&polls);
	return done;
}
static void h_restart(struct netdev_queue *txq, bool wake)
{
	if (this_cpu_read(in_poll)) at(P_RESTART);
	if (wake) netif_tx_wake_queue(txq); else netif_tx_start_queue(txq);
}
static void h_stop(struct netdev_queue *txq) { at(P_STOP); netif_tx_stop_queue(txq); stops++; at(P_STOPPED); }

/* A step for a poll: stay here until the teardown on the other CPU is over (it did not wait)
 * or has been waiting for this poll for 20 ms.
 */
static void hold_poll(void)
{
	held_at = resets; WRITE_ONCE(torn_down, false); WRITE_ONCE(quiesce_ns, 0); WRITE_ONCE(holding, true);
	smp_mb();
	WRITE_ONCE(held, true);
	CHECK(WAIT(READ_ONCE(torn_down) || (READ_ONCE(quiesce_ns) && ktime_get_mono_fast_ns() > READ_ONCE(quiesce_ns) + 20000000), 3000),
	      "setup: no teardown came while the poll was on hold");
	WRITE_ONCE(held, false);
}
static bool poll_held(void) { return CHECK(WAIT(READ_ONCE(held), 1000), "setup: no poll came to the hold point"); }
/* Interrupt vector v and hold its poll at p. The teardown needs RTNL then, so nobody else may
 * have it and be stuck behind the poll: let linkwatch finish, and keep RTNL until the poll is there.
 */
static bool hold(u32 v, enum point p)
{
	bool ok;
	CHECK(WAIT(!test_bit(__LINK_STATE_LINKWATCH_PENDING, &fdev->state), 3000), "setup: linkwatch does not run");
	rtnl_lock();
	step[p] = hold_poll;
	nic_irq(v);
	ok = poll_held();
	rtnl_unlock();
	return ok;
}
static void poll_over(void) { CHECK(WAIT(!atomic_read(&polls), 4000), "a poll does not end"); WRITE_ONCE(holding, false); }

static rx_handler_result_t rx_handler(struct sk_buff **pskb)
{
	struct sk_buff *skb = *pskb;
	const u8 *d = skb_mac_header(skb);
	u32 id = get_unaligned_be32(d + 14), q = id >> 28, seq = id & 0xfffffff, len = skb->len + ETH_HLEN, i;
	if (skb->protocol != htons(PROTO) || q >= RXQ || seq < rx_next[q] || len != rx_len(seq)) bad("RX: a wrong or repeated frame");
	else {
		for (i = 18; i < len && d[i] == pat(id, i); i++) ;
		CHECK(i == len, "RX queue %u: a frame is damaged", q);
		rx_next[q] = seq + 1; WRITE_ONCE(rx_ok[q], rx_ok[q] + 1);
	}
	consume_skb(skb);
	return RX_HANDLER_CONSUMED;
}

static void tx_free(struct sk_buff *skb)
{
	u32 id = (ulong)skb_shinfo(skb)->destructor_arg, q = id >> 28, seq = id & 0xfffffff;
	if ((tx_log[q][seq]++ & ~TX_SENT)) bad("TX queue %u: an skb was freed twice", q);
	if (!(tx_log[q][seq] & TX_SENT)) atomic_inc(&tx_unsent[q]);
	atomic_inc(&tx_freed[q]);
}
/* mixed: every third frame has 1 to MAX_SKB_FRAGS fragments */
static struct sk_buff *tx_new(u32 q, bool mixed)
{
	u32 seq = tx_sent[q], id = q << 28 | seq, len = 60 + seq * 37 % 900, off = len, i, k;
	u32 frags = mixed && seq % 3 == 0 ? 1 + seq / 3 % MAX_SKB_FRAGS : 0;
	struct sk_buff *skb = alloc_skb(len, GFP_KERNEL | __GFP_NOFAIL);
	u8 *b = skb_put(skb, len);
	memset(b, 0xff, 6); memset(b + 6, 2, 6);
	put_unaligned_be16(PROTO, b + 12); put_unaligned_be32(id, b + 14);
	for (k = 18; k < len; k++) b[k] = pat(id, k);
	for (i = 0; i < frags; i++) {
		struct page *page = alloc_page(GFP_KERNEL | __GFP_NOFAIL);
		u32 l = 50 + i * 8;
		for (k = 0; k < l; k++) ((u8 *)page_address(page))[k] = pat(id, off + k);
		skb_add_rx_frag(skb, i, page, 0, l, PAGE_SIZE);
		off += l;
	}
	skb->dev = fdev; skb->protocol = htons(PROTO);
	skb_reset_mac_header(skb); skb_set_network_header(skb, ETH_HLEN);
	skb_shinfo(skb)->destructor_arg = (void *)(ulong)id;
	skb->destructor = tx_free;
	WRITE_ONCE(tx_sent[q], seq + 1);
	return skb;
}
static struct netdev_queue *txq_of(u32 q) { return netdev_get_tx_queue(fdev, q); }
static bool stopped(u32 q) { return netif_tx_queue_stopped(txq_of(q)); }
/* Straight to the driver, past the qdisc. A frame that is not taken stays with the caller. */
static netdev_tx_t xmit(struct sk_buff *skb, u32 q, bool more)
{
	netdev_tx_t rc;
	skb_set_queue_mapping(skb, q);
	__netif_tx_lock_bh(txq_of(q));
	rc = netdev_start_xmit(skb, fdev, txq_of(q), more);
	__netif_tx_unlock_bh(txq_of(q));
	return rc;
}
static void send(u32 q, bool mixed, bool more)
{
	struct sk_buff *skb = tx_new(q, mixed);
	if (!CHECK(xmit(skb, q, more) == NETDEV_TX_OK, "TX queue %u: BUSY on a queue that is not stopped", q)) kfree_skb(skb);
}
/* Through the qdisc. */
static void queue(u32 q, bool mixed)
{
	struct sk_buff *skb = tx_new(q, mixed);
	skb_record_rx_queue(skb, q); /* selects the TX queue */
	dev_queue_xmit(skb);
}
/* And the poll is over. */
static void complete_tx_done(u32 q, u32 n)
{
	CHECK(complete_tx(q, n), "setup: TX queue %u has nothing to complete", q);
	CHECK(WAIT((u16)READ_ONCE(ftp->tx_ring[q].BeginHwDesCloPtr) == nic.tx[q].pos && !atomic_read(&polls), 1000), "TX queue %u: no poll after an interrupt", q);
}
static u32 left(u32 q) { return READ_ONCE(tx_sent[q]) - atomic_read(&tx_freed[q]); }
/* BQL stops a queue long before the ring is full, and dql_reset() leaves a limit of 0.
 * The minimum takes effect when a frame completes: needed after open and after every reset.
 */
static void open_bql(u32 q)
{
	txq_of(q)->dql.min_limit = 1 << 30;
	send(q, false, false);
	complete_tx_done(q, ALL);
}
/* Send frames of one descriptor until the driver stops the queue. */
static void fill(u32 q)
{
	u32 n;
	open_bql(q);
	for (n = 0; n < NUM_TX_DESC && !stopped(q); n++) send(q, false, false);
	CHECK(stopped(q) && n > NUM_TX_DESC / 2, "setup: queue %u stopped after %u frames", q, n);
}

/* Wait for the link work and for the checks it schedules itself. */
static void settle(void)
{
	u32 i;
	for (i = 0; i < 40; i++) {
		h_synchronize_irq(LINK_VEC);
		flush_delayed_work(&ftp->linkchg_task); flush_delayed_work(&ftp->reset_task);
		if (!delayed_work_pending(&ftp->linkchg_task) && !delayed_work_pending(&ftp->reset_task)) return;
	}
	bad("the link check never ends");
}
static bool carrier(void) { return netif_carrier_ok(fdev); }
static void link_down(void) { phy(false); settle(); CHECK(!carrier(), "carrier on after link-down"); }
static void link_up(void)
{
	phy(true); settle();
	CHECK(carrier(), "carrier off after link-up");
	CHECK(WAIT(rcu_access_pointer(txq_of(0)->qdisc) != &noop_qdisc && rcu_access_pointer(txq_of(1)->qdisc) != &noop_qdisc, 3000), "setup: no qdisc");
}

/* Without an interrupt the driver does not look at the link again. */
static void quiet(void)
{
	u32 r = resets, reads = phy_reads;
	msleep(100);
	CHECK(r == resets && reads == phy_reads, "the link check goes on without an interrupt");
}

/* No event waits, no poll runs, and all interrupts are enabled. */
static bool idle(void)
{
	u32 isr = READ_ONCE(nic.isr) & ftp->intr_mask;
	smp_rmb(); /* the handler masks before it acks */
	return !isr && !(~READ_ONCE(nic.imr) & ftp->intr_mask) && !atomic_read(&polls);
}
static void wait_idle(void) { CHECK(WAIT(idle(), 1000), "the port does not become idle: IMR %08x ISR %08x", nic.imr, nic.isr); }

/* More than a ring of frames through every queue. */
static void traffic(const char *when)
{
	u32 q, i, ok, unsent;
	for (q = 0; q < RXQ && !failed(); q++) {
		ok = rx_ok[q] + 300;
		for (i = 0; i < 300; i++) {
			if (!CHECK(WAIT(nic_rx(q), 200), "%s: RX queue %u is stuck", when, q)) return;
			nic_irq(q);
		}
		CHECK(WAIT(READ_ONCE(rx_ok[q]) == ok, 1000), "%s: RX queue %u lost %u frames", when, q, ok - rx_ok[q]);
	}
	for (q = 0; q < TXQ && !failed(); q++) {
		unsent = atomic_read(&tx_unsent[q]);
		for (i = 0; i < 300; i++) {
			if (!CHECK(WAIT(!stopped(q), 200), "%s: TX queue %u stays stopped", when, q)) return;
			send(q, true, false);
			if (i % 8 == 7) complete_tx(q, ALL);
		}
		complete_tx(q, ALL);
		CHECK(WAIT(!left(q), 1000), "%s: TX queue %u keeps %u skbs", when, q, left(q));
		CHECK(atomic_read(&tx_unsent[q]) == unsent, "%s: TX queue %u drops frames", when, q);
	}
	wait_idle();
}
/* The port works after a teardown. */
static void restart(void) { if (!failed()) { link_up(); traffic("link-up"); } }
/* Every RX descriptor belongs to the NIC and has its own buffer; same: the one it had after open. */
static void check_rx_ring(const char *when, bool same)
{
	u32 q, i, own = 0, addr = 0, end = 0;
	for (q = 0; q < RXQ; q++) for (i = 0; i < NUM_RX_DESC; i++) {
		struct RxDescV3 *d = rx_desc(q, i);
		u32 st = le32_to_cpu(d->RxDescNormalDDWord4.opts1);
		u64 a = le64_to_cpu(d->addr);
		own += !(st & DescOwn);
		end += !(st & RingEnd) != (i != NUM_RX_DESC - 1);
		addr += !is_rx_page(a) || a != ftp->rx_ring[q].RxBufferDmaPhyAddr[i] || (same && a != snap[q][i]);
	}
	CHECK(!own, "%s: %u RX descriptors without DescOwn", when, own);
	CHECK(!addr, "%s: %u RX descriptors with a wrong address", when, addr);
	CHECK(!end, "%s: RingEnd is wrong on %u RX descriptors", when, end);
}
/* down: rtl8125_init_rings() resets the other indexes later. */
static void check_empty(const char *when, bool down)
{
	u32 q;
	for (q = 0; q < TXQ; q++) {
		CHECK(!ftp->tx_ring[q].cur_tx && !ftp->tx_ring[q].dirty_tx, "%s: TX queue %u is at %u and %u", when, q, ftp->tx_ring[q].cur_tx, ftp->tx_ring[q].dirty_tx);
		CHECK(!left(q), "%s: TX queue %u keeps skbs", when, q);
		CHECK(stopped(q), "%s: TX queue %u is not stopped", when, q);
	}
	CHECK(down || !rings_used(), "%s: a ring index is not 0", when);
}

/* ---- Link ---- */
/* Link-down waits for a running poll: in the middle of a received frame, or just after it has read
 * the close pointer.
 */
static void link_down_under_poll(u32 v, enum point p)
{
	if (!hold(v, p)) return;
	link_down();
	poll_over();
	check_rx_ring("link-down", false);
	check_empty("link-down", false);
	restart();
}
static void l1(void) { nic_rx(0); link_down_under_poll(0, P_ALLOC); }
static void l10(void)
{
	u32 i;
	for (i = 0; i < 5; i++) send(0, false, false);
	CHECK(nic_tx(0, ALL) == 5, "setup: the NIC did not send");
	link_down_under_poll(TX_VEC(0), P_CLOSE_PTR);
}
/* Link-down needs no memory. */
static void l2(void)
{
	traffic("before");
	no_memory = true;
	link_down();
	check_rx_ring("link-down", true);
	restart();
	no_memory = false;
}
/* The state after link-down, with frames in flight. */
static void l3(void)
{
	u32 q, i, n = 0;
	traffic("before");
	for (q = 0; q < TXQ; q++) for (i = 0; i < 20; i++) send(q, true, false);
	link_down();
	check_rx_ring("link-down", false);
	check_empty("link-down", false);
	for (q = 0; q < TXQ; q++) {
		struct dql *dql = &txq_of(q)->dql;
		CHECK(dql->num_queued == dql->num_completed, "BQL of queue %u has bytes in flight", q);
		for (i = 0; i < NUM_TX_DESC; i++) n += le32_to_cpu(ftp->tx_ring[q].TxDescArray[i].opts1) != (i == NUM_TX_DESC - 1 ? RingEnd : 0);
	}
	CHECK(!n, "%u TX descriptors are not clean", n);
	CHECK(nic.imr == BIT(LINK_VEC), "wrong interrupts are enabled: %08x", nic.imr);
	restart();
}
/* A bounce: the MAC may be locked up, so stop NAPI, reset the chip and start again, once. */
static void l4a(void)
{
	u32 r, i, dirty = dirty_resets;
	traffic("before");
	for (i = 0; i < 5; i++) send(0, false, false);
	r = resets;
	phy(false); phy(true);
	settle();
	CHECK(resets == r + 2, "%u chip resets, want link-down and link-up", resets - r);
	CHECK(dirty_resets == dirty, "chip reset with NAPI enabled and live ring indexes");
	CHECK(carrier(), "carrier off after the bounce");
	CHECK(!left(0), "the frames in flight are not freed");
	quiet();
	if (failed()) return;
	traffic("after");
	link_down(); link_up(); /* the link interrupt still works */
}
/* The check that the driver schedules itself must leave a working port alone. */
static void l4b(void)
{
	u32 r, i, rx, cur, dirty, reads = phy_reads;
	traffic("before");
	for (i = 0; i < 5; i++) send(0, false, false);
	r = resets; rx = ftp->rx_ring[0].cur_rx; cur = ftp->tx_ring[0].cur_tx; dirty = ftp->tx_ring[0].dirty_tx;
	rtl8125_schedule_linkchg_work(ftp);
	settle();
	CHECK(phy_reads != reads, "setup: no link check");
	CHECK(resets == r, "chip reset with the carrier on");
	CHECK(rx && cur != dirty && ftp->rx_ring[0].cur_rx == rx && ftp->tx_ring[0].cur_tx == cur && ftp->tx_ring[0].dirty_tx == dirty, "the ring indexes changed");
	CHECK(carrier(), "carrier off");
	if (!failed()) traffic("after");
}
/* A bounce of a port that is down changes nothing, but the next link-up must still interrupt. */
static void l4c(void)
{
	link_down();
	phy(true); phy(false);
	settle();
	CHECK(!carrier(), "carrier on without a link");
	restart();
}
/* A link change after the driver masked its interrupts: the reset acks it, no interrupt follows. */
static u32 irqs_then, reads_then;
static void lose(bool up) { phy(up); irqs_then = link_irqs; reads_then = phy_reads; }
static void link_returns(void) { lose(true); }
static void link_goes(void) { lose(false); }
static void lost_event(const char *what, bool up)
{
	settle();
	CHECK(carrier() == up, "%s: the carrier stays %s", what, up ? "off" : "on");
	CHECK(!step[P_MASKED] && link_irqs == irqs_then, "%s: the event is not lost", what);
	CHECK(phy_reads - reads_then <= 3, "%s: %u link checks", what, phy_reads - reads_then);
	quiet();
}
static void l5(void)
{
	step[P_MASKED] = link_returns;
	phy(false);
	lost_event("link returns during link-down", true);
	if (failed()) return;
	/* The same when link-down is the answer to a check that no interrupt asked for. */
	WRITE_ONCE(nic.link, false);
	step[P_MASKED] = link_returns;
	rtl8125_schedule_linkchg_work(ftp);
	lost_event("link returns during a late link-down", true);
	if (!failed()) traffic("after");
}
static void l6(void)
{
	link_down();
	step[P_MASKED] = link_goes;
	phy(true);
	lost_event("link lost during link-up", false);
	restart();
}
/* A bounce around link-up, down and up again before the handler runs: one interrupt. Before the
 * reset of link-up it needs nothing more, after the start of the chip exactly one more restart.
 */
static void bounce(void) { nic_irq(LINK_VEC); }
static void l6b(void)
{
	u32 r;
	link_down();
	r = resets;
	phy(true); bounce();
	settle();
	CHECK(carrier() && resets == r + 1, "%u chip resets for one link-up", resets - r);
	link_down();
	r = resets;
	step[P_PHY_READ] = bounce;
	link_up();
	CHECK(!step[P_PHY_READ], "setup: no PHY read after the start");
	CHECK(resets == r + 3, "%u chip resets, want link-up, link-down and link-up", resets - r);
	quiet();
	traffic("after");
}
/* A TX timeout while received frames wait: the NIC has destroyed the addresses of their descriptors. */
static void l7(void)
{
	u32 q, i, n = 0, r = resets;
	for (q = 0; q < RXQ; q++) for (i = 0; i < 5 + q; i++) nic_rx(q);
	for (q = 0; q < RXQ; q++) for (i = 0; i < NUM_RX_DESC; i++) n += rx_desc(q, i)->addr == RX_JUNK && !(le32_to_cpu(rx_desc(q, i)->RxDescNormalDDWord4.opts1) & DescOwn);
	CHECK(n == 5 + 6 + 7 + 8, "setup: %u received frames wait", n);
	rtl8125_tx_timeout(fdev, 0);
	flush_delayed_work(&ftp->reset_task);
	CHECK(resets == r + 1, "reset: %u chip resets", resets - r);
	check_rx_ring("reset", true);
	check_empty("reset", false);
	restart();
}
static void set_mtu(int mtu, const char *when)
{
	u32 n = napi_enables, i;
	int rc;
	rtnl_lock(); rc = dev_set_mtu(fdev, mtu); rtnl_unlock();
	CHECK(!rc, "%s: MTU change returns %d", when, rc);
	CHECK(napi_enables == n + 1, "%s: NAPI enabled %u times", when, napi_enables - n);
	for (i = 0; i < ftp->irq_nvecs; i++) CHECK(!napi_off[i], "%s: NAPI stays disabled", when);
	settle();
}
static void l8(void)
{
	u32 r;
	traffic("before");
	set_mtu(1400, "link up");
	CHECK(carrier(), "link up: carrier off after the MTU change");
	traffic("link up");
	link_down();
	r = resets;
	set_mtu(1300, "link down");
	CHECK(resets == r + 1, "link down: %u chip resets", resets - r);
	CHECK(!carrier(), "link down: carrier on after the MTU change");
	link_up(); traffic("link down");
	no_memory = true;
	set_mtu(1200, "no memory");
	if (!failed()) { check_rx_ring("no memory", true); traffic("no memory"); }
	/* The end of every case closes the port: rtl8125_down() must find NAPI enabled. */
	no_memory = false;
}
/* A TX poll has decided to restart the queue when the teardown starts. */
static void l9(void)
{
	static const char *const name[] = { "link-down", "reset", "rtl8125_down" };
	u32 i;
	for (i = 0; i < 3; i++) {
		if (i) link_up();
		fill(0);
		nic_tx(0, ALL);
		if (!hold(TX_VEC(0), P_RESTART)) return;
		if (i == 0) link_down();
		if (i == 1) { rtl8125_tx_timeout(fdev, 0); flush_delayed_work(&ftp->reset_task); }
		if (i == 2) { rtnl_lock(); rtl8125_down(ftp, fdev); }
		poll_over();
		check_empty(name[i], i == 2);
		if (i == 2) { CHECK(!rtl8125_init_rings(ftp), "no memory"); rtl8125_enable_napi(ftp); rtnl_unlock(); }
	}
}
/* A timer is to poll the queue again. It must not fire while the rings are rebuilt. */
static u64 l11_due;
static void l11_frame(void)
{
	u32 ok = rx_ok[0] + 1;
	nic_rx(0); nic_irq(0);
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == ok && !atomic_read(&polls), 1000) && hrtimer_active(&ftp->napi[0].timer), "setup: no timer");
	l11_due = hrtimer_get_expires_ns(&ftp->napi[0].timer);
}
static void l11_expire(void)
{
	struct napi_struct *n = &ftp->napi[0];
	if (CHECK(napi_off[0] && !hrtimer_active(&n->timer), "NAPI or its timer is still on at the chip reset"))
		CHECK(timer_cancelled, "setup: the timer fired before the teardown");
	/* If it was not cancelled after all, h_poll sees its poll. */
	CHECK(WAIT(ktime_get_ns() > l11_due + NSEC_PER_MSEC, 1000), "setup: the timer is not due");
}
static void l11(void)
{
	WRITE_ONCE(fdev->gro_flush_timeout, 10 * NSEC_PER_MSEC);
	step[P_CARRIER_OFF] = l11_frame;
	step[P_RESET] = l11_expire;
	link_down();
	CHECK(!step[P_CARRIER_OFF] && !step[P_RESET], "setup: no reset");
	WRITE_ONCE(fdev->gro_flush_timeout, 20000);
	restart();
}
/* Queue more than a ring of frames, wait for every skb, repeat. More frames would hide a lost restart. */
static int sender(void *arg)
{
	u32 q = (long)arg, i, k;
	for (i = 0; !kthread_should_stop();) {
		if (!carrier() || left(q) || tx_sent[q] > TX_MAX - 1000) { usleep_range(10, 20); continue; }
		for (k = 0; k < 600; k++) queue(q, i & 1);
		i++; /* only here: every second batch has fragments */
	}
	return 0;
}
static bool start(bool rx)
{
	u32 i;
	nic_rx_on = rx;
	for (i = 0; i <= TXQ && !failed(); i++) {
		struct task_struct *t = i ? kthread_run(sender, (void *)(i - 1ul), "sender%u", i - 1) : kthread_run_on_cpu(nic_run, NULL, NIC_CPU, "fakenic%u");
		if (CHECK(!IS_ERR(t), "setup: no thread")) threads[i] = t;
	}
	return !failed();
}
/* The senders end first: the NIC still has to send their frames. */
static void stop(void)
{
	u32 i;
	for (i = 1; i <= TXQ; i++) if (threads[i]) {
		kthread_stop(threads[i]); threads[i] = NULL;
		CHECK(WAIT(!left(i - 1), 3000), "TX queue %u keeps %u skbs", i - 1, left(i - 1));
	}
	if (threads[0]) kthread_stop(threads[0]);
	threads[0] = NULL;
}
/* Everything at once: link, bounce, MTU and reset under two-way traffic. */
static void l12(void)
{
	u32 q, i, x = 1, first = resets, ok[RXQ], sent[TXQ];
	memcpy(ok, rx_ok, sizeof(ok)); memcpy(sent, nic.tx_done, sizeof(sent));
	if (!start(true)) return;
	for (i = 0; i < 80 && !failed(); i++) {
		x = x * 1103515245 + 12345; /* the same order in every run */
		switch (x >> 16 & 7) {
		case 0: case 1: phy(!nic.link); break;
		case 2: phy(false); phy(true); break;
		case 3: phy(false); msleep(x >> 20 & 31); phy(true); break;
		case 4: case 5:
			rtnl_lock(); CHECK(!dev_set_mtu(fdev, 1280 + i), "MTU change fails"); rtnl_unlock();
			break;
		default:
			rtl8125_tx_timeout(fdev, 0); flush_delayed_work(&ftp->reset_task);
			phy(false); phy(true); /* the reset restarts autonegotiation */
		}
		msleep(x >> 20 & 63);
	}
	for (q = 0; q < RXQ; q++) CHECK(READ_ONCE(rx_ok[q]) - ok[q] > 1000, "RX queue %u got only %u frames", q, rx_ok[q] - ok[q]);
	for (q = 0; q < TXQ; q++) CHECK(READ_ONCE(nic.tx_done[q]) - sent[q] > 1000, "TX queue %u sent only %u frames", q, nic.tx_done[q] - sent[q]);
	phy(true); settle();
	CHECK(carrier(), "carrier off at the end");
	stop();
	CHECK(atomic_read(&rx_pages) == RXQ * NUM_RX_DESC, "%d RX buffers", atomic_read(&rx_pages));
	snprintf(note, sizeof(note), "resets=%u rx=%u tx=%u", resets - first, rx_ok[0] + rx_ok[1] + rx_ok[2] + rx_ok[3], tx_sent[0] + tx_sent[1]);
	wait_idle();
	if (!failed()) traffic("after");
}
/* One vector (RTL8125A): receive, transmit and link share IMR0. A poll has it masked: so it stays. */
static void l13(void)
{
	u32 r = resets;
	CHECK(ftp->HwCurrIsrVer == 1 && ftp->LinkChgShift == 5, "setup: not a single vector");
	RTL_W32(ftp, IMR0_8125, 0);
	rtnl_lock(); rtl8125_check_link_status(fdev); rtnl_unlock();
	CHECK(!RTL_R32(ftp, IMR0_8125), "the link check unmasks %08lx under a poll", RTL_R32(ftp, IMR0_8125));
	CHECK(resets == r, "chip reset with the carrier on");
	/* A bounce with the normal mask. The case calls the real handler itself. */
	RTL_W32(ftp, IMR0_8125, ftp->intr_mask);
	*(u32 __force *)(ftp->mmio_addr + ISR0_8125) = LinkChg;
	local_irq_disable(); rtl8125_interrupt(1, &ftp->napi[0]); local_irq_enable();
	settle();
	CHECK(resets == r + 2, "%u chip resets after a bounce, want link-down and link-up", resets - r);
	CHECK(carrier() && !atomic_read(&polls), "carrier off after the bounce");
}

/* netpoll calls the interrupt handlers itself: only those with a ring, and it is no link change. */
static void l14(void)
{
	u32 r = resets, reads = phy_reads, ok = rx_ok[0] + 1;
	nic_rx(0);
	polled = 0;
	local_irq_disable(); fdev->netdev_ops->ndo_poll_controller(fdev); local_irq_enable();
	CHECK(!delayed_work_pending(&ftp->linkchg_task), "netpoll starts a link check");
	settle();
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == ok && !atomic_read(&polls), 1000), "netpoll does not receive");
	CHECK(WAIT(READ_ONCE(polled) == (0xf | BIT(16) | BIT(18)), 100), "netpoll polls the vectors %08lx", polled);
	CHECK(resets == r && reads == phy_reads && carrier(), "netpoll restarts the link");
	if (!failed()) traffic("after");
}

/* ---- TX ---- */
/* The ring is full, the qdisc holds the rest, and nobody sends any more. */
static void t1(void)
{
	u32 i, ring;
	open_bql(0);
	for (i = 0; i < 2 * NUM_TX_DESC; i++) queue(0, false);
	ring = ftp->tx_ring[0].cur_tx - ftp->tx_ring[0].dirty_tx;
	/* No skb is freed, so what is not in the ring is in the qdisc. */
	if (!CHECK(stopped(0) && ring == NUM_TX_DESC - MAX_SKB_FRAGS && left(0) == 2 * NUM_TX_DESC, "setup: %u of %u frames in the ring", ring, left(0))) return;
	for (i = 0; i < 100 && left(0); i++) { complete_tx(0, ALL); msleep(5); }
	CHECK(!left(0), "%u frames stay in the qdisc of an empty ring", left(0));
	CHECK(!atomic_read(&tx_unsent[0]), "%d frames are dropped", atomic_read(&tx_unsent[0]));
}
/* A frame meets a full ring. The last completion comes just before the driver stops the queue, or later. */
static void complete_all_0(void) { complete_tx_done(0, ALL); }
static void t2(void)
{
	struct sk_buff *skb;
	ulong dropped = fdev->stats.tx_dropped;
	u32 late;
	for (late = 0; late < 2; late++) {
		fill(0);
		netif_tx_start_queue(txq_of(0)); /* a late restart let it through */
		if (!late) step[P_STOP] = complete_all_0;
		skb = tx_new(0, false);
		if (!CHECK(xmit(skb, 0, false) == NETDEV_TX_BUSY && !tx_log[0][tx_sent[0] - 1], "a full ring does not leave the frame to the caller")) return;
		CHECK(!step[P_STOP], "setup: the queue was not stopped");
		CHECK(stopped(0) == late, late ? "the queue runs with a full ring" : "the queue stays stopped with an empty ring");
		CHECK(fdev->stats.tx_dropped == dropped, "tx_dropped counts a frame that is not dropped");
		if (late) complete_tx_done(0, ALL);
		CHECK(!stopped(0), "the queue stays stopped after the completion");
		if (!CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "an empty ring returns BUSY")) { kfree_skb(skb); return; }
		complete_tx_done(0, ALL);
	}
	CHECK(!left(0), "skbs left");
}
/* Poll A sees a stopped queue and room. Before it restarts the queue, the sender does that itself,
 * fills the ring and stops the queue again. The restart of A then undoes this newer stop.
 */
static bool t3_undone;
static void t3_wait(void)
{
	WRITE_ONCE(held, true);
	CHECK(WAIT(READ_ONCE(released), 3000), "setup: no second stop while the poll was on hold");
	WRITE_ONCE(held, false);
}
static void t3_room(void) { step[P_RESTART] = t3_wait; complete_tx(0, 40); poll_held(); }
static void t3_late(void) { bool was = stopped(0); WRITE_ONCE(released, true); poll_over(); t3_undone = was && !stopped(0); }
static void t3(void)
{
	u32 i;
	open_bql(0);
	step[P_STOPPED] = t3_room;
	for (i = 0; i < NUM_TX_DESC && step[P_STOPPED]; i++) send(0, false, false);
	if (!CHECK(!stopped(0) && !failed(), "setup: the sender did not restart the queue")) { t3_late(); return; }
	step[P_STOPPED] = t3_late;
	for (i = 0; i < NUM_TX_DESC && step[P_STOPPED]; i++) send(0, false, true);
	CHECK(t3_undone, "setup: the late restart did not undo the second stop");
	CHECK(nic.tx[0].tail == (u16)ftp->tx_ring[0].cur_tx, "no doorbell: %u frames wait in the ring", (u16)(ftp->tx_ring[0].cur_tx - nic.tx[0].tail));
	complete_tx_done(0, ALL);
}
/* A completion between carrier-off and the teardown must leave the queue stopped. */
static bool t4_stopped;
static void t4_complete(void) { complete_tx_done(0, ALL); t4_stopped = stopped(0); }
static void t4(void)
{
	fill(0);
	step[P_CARRIER_OFF] = t4_complete;
	link_down();
	CHECK(t4_stopped, "a completion restarts the queue with the carrier off");
	link_up();
	CHECK(!stopped(0) && !stopped(1), "link-up leaves a queue stopped");
	traffic("link-up");
}
/* The indexes wrap at 2^32 and the close pointer at 2^16. */
static void t5(void)
{
	static const u32 seed[] = { 0xffffff00, 0xffffffff, 0x0000ff80, 0x7fffffc0 };
	u32 i, n, q;
	for (i = 0; i < 2 * ARRAY_SIZE(seed); i++) {
		u32 s = seed[i / 2], rounds;
		struct rtl8125_tx_ring *ring = &ftp->tx_ring[q = i & 1];
		ring->cur_tx = ring->dirty_tx = s; ring->BeginHwDesCloPtr = (u16)s;
		nic.tx[q].pos = nic.tx[q].tail = s;
		txq_of(q)->dql.min_limit = 1 << 30;
		for (rounds = 0; rounds < 4; rounds++) {
			for (n = 0; n < NUM_TX_DESC && !stopped(q); n++) send(q, true, n & 1);
			CHECK(stopped(q), "setup: the ring did not fill");
			complete_tx_done(q, 7);
			complete_tx_done(q, ALL);
			CHECK(!left(q) && !stopped(q) && !atomic_read(&tx_unsent[q]), "wrap at %08x: %u skbs left", s, left(q));
		}
		CHECK(ring->cur_tx == ring->dirty_tx && ring->cur_tx - s > 3 * 128, "wrap at %08x: wrong indexes", s);
	}
}
/* Queue 0 has BQL, queue 1 fills its ring. */
static void t6(void)
{
	u32 q, n;
	open_bql(1);
	if (failed() || !start(false)) return;
	for (q = 0; q < TXQ; q++) while (READ_ONCE(tx_sent[q]) < 1200000 && !failed()) {
		n = atomic_read(&tx_freed[q]);
		CHECK(WAIT(atomic_read(&tx_freed[q]) != n, 3000), "TX queue %u stalls: %u skbs left", q, left(q));
	}
	stop();
	CHECK(!fdev->stats.tx_dropped, "tx_dropped=%lu", fdev->stats.tx_dropped);
	for (q = 0; q < TXQ; q++) CHECK(!atomic_read(&tx_unsent[q]), "TX queue %u: %d skbs freed but not sent", q, atomic_read(&tx_unsent[q]));
	CHECK(stops, "setup: the ring never filled");
	snprintf(note, sizeof(note), "tx=%u stops=%u", tx_sent[0] + tx_sent[1], stops);
}

/* ---- Polling ---- */
static void p1(void)
{
	/* setup() called the real netdev_sw_irq_coalesce_default_on(), as probe does. */
	CHECK(fdev->gro_flush_timeout == 20000 && fdev->napi_defer_hard_irqs == 1, "gro_flush_timeout=%lu napi_defer_hard_irqs=%u",
	      fdev->gro_flush_timeout, fdev->napi_defer_hard_irqs);
}
/* An idle queue must get its interrupt back soon. */
static void p2(void)
{
	u32 n = empty_polls;
	nic_rx(0); nic_irq(0);
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == 1 && idle(), 1000), "the interrupt does not come back");
	n = empty_polls - n;
	CHECK(n <= 2, "%u empty polls after one frame", n);
	snprintf(note, sizeof(note), "empty_polls=%u", n);
}
/* A frame between the last look at the ring and the unmask: the latched event brings it in. */
static void p3_frame(void) { nic_rx(0); nic_irq(0); }
static void p3(void)
{
	step[P_UNMASK] = p3_frame;
	nic_rx(0); nic_irq(0);
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == 2, 1000), "%u of 2 frames delivered", rx_ok[0]);
}

static const struct { const char *name; void (*run)(void); } cases[] = {
	{ "L1", l1 }, { "L2", l2 }, { "L3", l3 }, { "L4a", l4a }, { "L4b", l4b }, { "L4c", l4c }, { "L5", l5 }, { "L6", l6 }, { "L6b", l6b }, { "L7", l7 },
	{ "L8", l8 }, { "L9", l9 }, { "L10", l10 }, { "L11", l11 }, { "L12", l12 }, { "L13", l13 }, { "L14", l14 },
	{ "T1", t1 }, { "T2", t2 }, { "T3", t3 }, { "T4", t4 }, { "T5", t5 }, { "T6", t6 },
	{ "P1", p1 }, { "P2", p2 }, { "P3", p3 },
};

/* What rtl8125_init_board() and rtl8125_probe() do, without PCI. */
static int setup(void)
{
	bool single = !strcmp(test, "L13");
	u32 i, q;
	int rc;
	spin_lock_init(&nic.lock);
	for (i = 0; i < 32; i++) { INIT_CSD(&irq_csd[i], irq_run, (void *)(ulong)i); napi_off[i] = true; }
	for (q = 0; q < TXQ; q++) if (!(tx_log[q] = vzalloc(TX_MAX))) return -ENOMEM;
	if (!(pci = kzalloc(sizeof(*pci), GFP_KERNEL))) return -ENOMEM;
	pdev = platform_device_register_simple("r8125h", -1, NULL, 0);
	if (IS_ERR(pdev)) { rc = PTR_ERR(pdev); pdev = NULL; return rc; }
	pdev->dev.dma_mask = &pdev->dev.coherent_dma_mask;
	dma_set_mask_and_coherent(&pdev->dev, DMA_BIT_MASK(64));
	pdev->dev.dma_coherent = true; /* the model writes through the cache */
	if (!(fdev = alloc_etherdev_mq(sizeof(*ftp), R8125_MAX_QUEUES))) return -ENOMEM;
	SET_NETDEV_DEV(fdev, &pdev->dev);
	ftp = netdev_priv(fdev);
	ftp->dev = fdev; ftp->pci_dev = pci; ftp->device = &pdev->dev;
	ftp->msg_enable = R8125_MSG_DEFAULT;
	if (!(ftp->mmio_addr = (void __iomem *)kzalloc(SZ_64K, GFP_KERNEL))) return -ENOMEM; /* PTP is at 0x6800 */
	ftp->mcfg = single ? CFG_METHOD_3 : CFG_METHOD_5;
	ftp->irq_nvecs = single ? 1 : 32;
	spin_lock_init(&ftp->phy_lock);
	rtl8125_init_software_variable(fdev);
	if (!single && (ftp->HwCurrIsrVer != 2 || ftp->num_rx_rings != RXQ || ftp->num_tx_rings != TXQ || ftp->RxDescType != RX_DESC_RING_TYPE_3 || ftp->LinkChgShift != LINK_VEC)) return -EINVAL;
	fdev->netdev_ops = &rtl8125_netdev_ops;
	fdev->watchdog_timeo = RTL8125_TX_TIMEOUT;
	fdev->irq = 1; /* what the pci_irq_vector() above says for vector 0 */
	rtl8125_init_napi(ftp);
	for (i = 0; i < ftp->irq_nvecs; i++) { real_poll[i] = ftp->napi[i].poll; ftp->napi[i].poll = h_poll; }
	fdev->features |= NETIF_F_SG | NETIF_F_IP_CSUM | NETIF_F_IPV6_CSUM | NETIF_F_RXCSUM | NETIF_F_HIGHDMA | NETIF_F_RXHASH;
	fdev->hw_features = fdev->features & ~NETIF_F_HIGHDMA;
	netdev_sw_irq_coalesce_default_on(fdev);
	rtl8125_init_all_schedule_work(ftp);
	if ((rc = rtl8125_set_real_num_queue(ftp))) return rc;
	/* No type the IP stack or networkd knows: only the frames of the case are on the wire. */
	fdev->type = ARPHRD_VOID; fdev->flags = IFF_NOARP;
	strscpy(fdev->name, "fake0", IFNAMSIZ); eth_hw_addr_random(fdev);
	if ((rc = register_netdev(fdev))) return rc;
	netif_carrier_off(fdev);
	rtnl_lock();
	rc = netdev_rx_handler_register(fdev, rx_handler, NULL);
	if (!rc) rc = dev_open(fdev, NULL);
	rtnl_unlock();
	if (rc) return rc;
	if (single) { nic.link = true; netif_carrier_on(fdev); return 0; }
	for (q = 0; q < RXQ; q++) for (i = 0; i < NUM_RX_DESC; i++) snap[q][i] = le64_to_cpu(rx_desc(q, i)->addr);
	check_rx_ring("open", true);
	link_up();
	return 0;
}
static void teardown(void)
{
	u32 q;
	stop();
	if (fdev && fdev->reg_state == NETREG_REGISTERED) {
		rtnl_lock(); dev_close(fdev); netdev_rx_handler_unregister(fdev); rtnl_unlock();
		for (q = 0; q < TXQ; q++) CHECK(!left(q), "close: TX queue %u leaks %u skbs", q, left(q));
		CHECK(!atomic_read(&rx_pages), "close: %d RX buffers leak", atomic_read(&rx_pages));
		unregister_netdev(fdev);
		rtl8125_cancel_all_schedule_work(ftp);
		for (q = 0; q < 32; q++) h_synchronize_irq(q);
	}
	if (fdev) { kfree((void __force *)ftp->mmio_addr); free_netdev(fdev); }
	if (pdev) platform_device_unregister(pdev);
	kfree(pci);
	for (q = 0; q < TXQ; q++) vfree(tx_log[q]);
}
static DECLARE_COMPLETION(finished);
static int run_case(void *run)
{
	int rc = setup();
	if (rc) bad("setup: %d", rc);
	if (!failed()) ((void (*)(void))run)();
	teardown();
	kthread_complete_and_exit(&finished, 0); /* the module may go away now */
}
static int __init h_init(void)
{
	struct task_struct *t;
	u32 i;
	for (i = 0; i < ARRAY_SIZE(cases) && strcmp(cases[i].name, test); i++) ;
	if (i == ARRAY_SIZE(cases) || num_online_cpus() < 4) return -EINVAL;
	t = kthread_run_on_cpu(run_case, cases[i].run, CASE_CPU, "rings%u");
	if (IS_ERR(t)) return PTR_ERR(t);
	if (!wait_for_completion_timeout(&finished, 90 * HZ)) {
		bad("hangs, reboot the VM");
		__module_get(THIS_MODULE); /* the thread still runs */
	}
	pr_info("rings[%s]: %s%s%s\n", test, failed() ? "FAIL " : "ok", note[0] && !failed() ? ": " : "", failed() ? why : note);
	return 0;
}
static void __exit h_exit(void) { }
module_init(h_init);
module_exit(h_exit);
MODULE_LICENSE("GPL");
