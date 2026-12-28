// Runs the real link, reset, MTU, TX, polling and suspend code against a model of the RTL8125.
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
enum point { P_ALLOC, P_CLOSE_PTR, P_RESTART, P_STOP, P_STOPPED, P_CARRIER_OFF, P_MASKED, P_RESET, P_UNMASK, P_PHY_READ,
	P_SLEEP, P_CLEAR_MASTER, P_IMR0_READ, P_IMR0_OFF, P_HANDLER, P_TCTR0, POINTS };
static void at(enum point p);
static bool no_memory; /* the page allocator fails */
static u32 h_read(const volatile void __iomem *addr, u32 size);
static void h_write(u32 v, volatile void __iomem *addr, u32 size);
static dma_addr_t h_mapped(struct page *page, ulong attrs, dma_addr_t addr);
static dma_addr_t h_map(struct device *d, void *p, size_t len, enum dma_data_direction dir);
static void h_unmap(struct device *d, dma_addr_t addr, size_t len, enum dma_data_direction dir);
static int h_padto(struct sk_buff *skb, u32 len, bool free_on_error);
static int h_cow_head(struct sk_buff *skb, u32 headroom);
static void h_sleep(void);
static int h_wake(void);
static void h_free_netdev(struct net_device *dev);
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
#define dma_map_page_attrs(d, p, o, l, dir, attrs) h_mapped(p, attrs, dma_map_page_attrs(d, p, o, l, dir, attrs))
#undef dma_map_single
#undef dma_unmap_single
#define dma_map_single(d, p, l, dir) h_map(d, p, l, dir)
#define dma_unmap_single(d, a, l, dir) h_unmap(d, a, l, dir)
#define __skb_put_padto(s, l, f) h_padto(s, l, f)
#define skb_cow_head(s, h) h_cow_head(s, h)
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
#define pci_clear_master(pdev) at(P_CLEAR_MASTER)
#define pci_enable_device(pdev) h_wake()
#define pci_prepare_to_sleep(pdev) h_sleep()
#define pci_disable_device(pdev) do { } while (0)
#define pci_save_state(pdev) do { } while (0)
#define pci_restore_state(pdev) do { } while (0)
#define pci_enable_wake(pdev, state, on) do { } while (0)
#define pci_free_irq_vectors(pdev) do { } while (0)
#define pci_release_regions(pdev) do { } while (0)
#define pci_clear_mwi(pdev) do { } while (0)
#define iounmap(addr) ((void)(addr))
#define free_netdev(d) h_free_netdev(d)
#define rtl8125_fw_release_firmware(fw) h_fw_release(fw)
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
#undef __skb_put_padto
#undef skb_cow_head
#undef free_netdev

#define RXQ 4
#define TXQ 2
#define LINK_VEC (bp ? 29 : 21)
#define TX_VEC(q) (bp && !one ? (q) : (q) ? 18 : 16)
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
static bool one, bp; /* a single vector; RTL8125BP: other vectors and 32-bit TX pointers */
static u32 nrx = RXQ, ntx = TXQ, ptr_mask, rxfmt; /* rxfmt: 1, 3 or 4, the version of the RX descriptors */
static struct {
	spinlock_t lock; /* one register write or one frame at a time */
	u32 imr, isr;
	u8 cmd; /* CmdTxEnb | CmdRxEnb: on */
	bool link;
	u16 phy[0x8000], mac[0x8000];
	u32 rx_pos[RXQ], rx_seq[RXQ];
	struct { u32 pos, tail; } tx[TXQ]; /* pos is the hardware close pointer */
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
static u32 resets, dirty_resets, phy_reads, napi_enables, empty_polls, stops, link_irqs, tail_writes, txconfig_reads, unsynced;
static bool dead; /* the NIC is off the bus: reads give all ones, writes are lost */
static bool asleep, touched; /* between suspend and resume; a register access came then */
static bool timer_on; /* the NIC has the timer that a single vector uses */
static struct hrtimer nic_timer;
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

static dma_addr_t h_mapped(struct page *page, ulong attrs, dma_addr_t addr)
{
	unsynced += !!(attrs & DMA_ATTR_SKIP_CPU_SYNC);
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
static void h_synchronize_irq(u32 v)
{
	/* synchronize_irq(0) waits for nothing. I4 shows what that does to a single vector. */
	if (v == ALL) { CHECK(one, "synchronize_irq() of a vector that is not set"); return; }
	while (!CHECK(WAIT(!atomic_read_acquire(&irqs[v]), 1000), "vector %u: the handler does not end", v)) ;
}

static u32 *reg32(u32 off) { return (u32 *)((u8 __force *)ftp->mmio_addr + off); }

/* A single vector has its events in ISR0 and IMR0. */
static void nic_event0(u32 event)
{
	unsigned long fl;
	bool fire;
	spin_lock_irqsave(&nic.lock, fl);
	*reg32(ISR0_8125) |= event;
	fire = *reg32(ISR0_8125) & *reg32(IMR0_8125);
	spin_unlock_irqrestore(&nic.lock, fl);
	irq_raise(fire);
}

static enum hrtimer_restart nic_timeout(struct hrtimer *t)
{
	if (*reg32(TIMER_INT0_8125)) nic_event0(PCSTimeout);
	return HRTIMER_NORESTART;
}

/* Latch an event. The message goes out now, or when the driver unmasks the vector. */
static void nic_irq(u32 v)
{
	unsigned long fl;
	u32 fire;
	if (one) { nic_event0(v == LINK_VEC ? LinkChg : v >= 16 ? TxOK : RxOK); return; }
	spin_lock_irqsave(&nic.lock, fl);
	nic.isr |= BIT(v);
	fire = nic.isr & nic.imr & BIT(v);
	spin_unlock_irqrestore(&nic.lock, fl);
	irq_raise(fire);
}
static void phy(bool up) { WRITE_ONCE(nic.link, up); nic_irq(LINK_VEC); }

/* The words of opts1, opts2 and the address in the RX descriptors V1, V3 and V4. */
static const struct { u8 opts1, opts2, addr, words; u32 whole; } rxd[] = {
	[1] = { 0, 1, 2, 4, FirstFrag | LastFrag }, [3] = { 7, 6, 4, 8, FirstFrag_V3 | LastFrag_V3 }, [4] = { 3, 2, 0, 4, FirstFrag | LastFrag },
};
static __le32 *rx_desc(u32 q, u32 i) { return (__le32 *)ftp->rx_ring[q].RxDescArray + i * rxd[rxfmt].words; }
static __le32 *rx_opts1(u32 q, u32 i) { return rx_desc(q, i) + rxd[rxfmt].opts1; }
static __le64 *rx_addr(u32 q, u32 i) { return (__le64 *)(rx_desc(q, i) + rxd[rxfmt].addr); }

/* Receive one frame. As on the chip, the write-back of a V3 or V4 descriptor destroys its address. */
static bool nic_rx(u32 q)
{
	__le32 *d;
	unsigned long fl;
	u32 i, st, len, id;
	u64 addr;
	u8 *b;
	bool ok = false;
	spin_lock_irqsave(&nic.lock, fl);
	i = nic.rx_pos[q] % NUM_RX_DESC;
	d = rx_desc(q, i);
	if (!(nic.cmd & CmdRxEnb) || !((st = le32_to_cpu(READ_ONCE(d[rxd[rxfmt].opts1]))) & DescOwn)) goto out;
	dma_rmb();
	addr = le64_to_cpu(*rx_addr(q, i));
	if (!CHECK(is_rx_page(addr), "RX queue %u: the NIC got the address of no buffer", q) ||
	    !CHECK(!!(st & RingEnd) == (i == NUM_RX_DESC - 1), "RX queue %u: RingEnd is wrong", q)) { nic.cmd = 0; goto out; }
	if (rxfmt != 1) *rx_addr(q, i) = RX_JUNK;
	id = q << 28 | nic.rx_seq[q]; len = rx_len(nic.rx_seq[q]++);
	b = phys_to_virt(addr);
	memcpy(b, fdev->dev_addr, 6); memset(b + 6, 2, 6);
	put_unaligned_be16(PROTO, b + 12); put_unaligned_be32(id, b + 14);
	for (i = 18; i < len; i++) b[i] = pat(id, i);
	put_unaligned_le32(~crc32_le(~0, b, len), b + len);
	d[rxd[rxfmt].opts2] = 0;
	dma_wmb();
	WRITE_ONCE(d[rxd[rxfmt].opts1], cpu_to_le32((len + 4) | rxd[rxfmt].whole | (st & RingEnd)));
	nic.rx_pos[q]++;
	ok = true;
out:
	spin_unlock_irqrestore(&nic.lock, fl);
	return ok;
}

/* Send one frame. Its descriptors and its payload must be right. The case checks the payload of an IP frame. */
static bool nic_tx_frame(u32 q)
{
	u32 st, len, k, id = 0, off = 0, seq, pos = nic.tx[q].pos;
	bool ip = false;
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
		if (!off) { ip = get_unaligned_be16(b + 12) != PROTO; id = get_unaligned_be32(b + (ip ? 8 : 14)); }
		for (k = off ? 0 : 18; !ip && k < len && b[k] == pat(id, off + k); k++) ;
		if (!ip && k < len) { bad("TX queue %u: a frame is damaged", q); return false; }
		off += len; pos = (pos + 1) & ptr_mask;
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

/* The queue of a TX pointer register, or -1. */
static int ptr_queue(u32 off, u32 reg, u32 reg_bp)
{
	u32 d = off - (bp ? reg_bp : reg);
	return !d ? 0 : d == (bp ? 8 : 4) ? 1 : -1;
}

/* A digest of the register writes, without addresses and random values. trace=1 logs them. */
static bool tracing, trace; module_param(trace, bool, 0444);
static u32 trace_n, trace_crc;
static void trace_write(u32 off, u32 size, u32 v)
{
	const u32 w[] = { off, size, v };
	if (off < 8 || (off >= RSS_KEY_8125 && off < RSS_KEY_8125 + RTL8125_RSS_KEY_SIZE) || (off & ~7) == TDSAR_Q0_LOW_8125 ||
	    (off & ~7) == TDSAR_Q1_LOW_8125 || (off - RDSAR_Q0_LOW_8125) < 8 || (off - RDSAR_Q1_LOW_8125) < 24) return;
	trace_n++; trace_crc = crc32_le(trace_crc, (const u8 *)w, sizeof(w));
	if (trace) pr_info("rings[%s]: write %04x/%u %08x\n", test, off, size, v);
}

static u32 h_read(const volatile void __iomem *addr, u32 size)
{
	const u8 *reg = (const u8 __force *)addr;
	u32 off = reg - (u8 __force *)ftp->mmio_addr, v = 0;
	int q;
	if (asleep) touched = true;
	txconfig_reads += off == TxConfig;
	if (READ_ONCE(dead)) return ALL;
	if ((q = ptr_queue(off, HW_CLO_PTR0_8125, HW_CLO_PTR0_8125BP)) >= 0) {
		v = smp_load_acquire(&nic.tx[q].pos);
		at(P_CLOSE_PTR);
		return v;
	}
	if ((q = ptr_queue(off, SW_TAIL_PTR0_8125, SW_TAIL_PTR0_8125BP)) >= 0) return nic.tx[q].tail;
	if (off == ISR0_8125 && in_hardirq()) at(P_HANDLER);
	if (off == IMR0_8125 && size == 4 && netif_carrier_ok(fdev)) at(P_IMR0_READ);
	memcpy(&v, reg, size);
	if (off == IMR0_8125 && size == 4 && netif_carrier_ok(fdev)) at(P_IMR0_READ);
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
	int q;
	if (asleep) touched = true;
	if (READ_ONCE(dead)) return;
	if (size < 4) v &= BIT(8 * size) - 1;
	if (tracing) trace_write(off, size, v);
	if (one && off == IMR0_8125 && !v && !in_interrupt()) at(P_IMR0_OFF);
	if (off == TCTR0_8125) at(P_TCTR0);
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
	case IMR0_8125: fire = one && (*reg32(ISR0_8125) & v); break;
	}
	if ((q = ptr_queue(off, SW_TAIL_PTR0_8125, SW_TAIL_PTR0_8125BP)) >= 0) { nic.tx[q].tail = v; tail_writes++; }
	memcpy(reg, &v, size);
	spin_unlock_irqrestore(&nic.lock, fl);
	if (one && off == IMR0_8125 && v == ftp->intr_mask && resets != held_at) WRITE_ONCE(torn_down, true); /* link-up is over */
	if (timer_on && off == TCTR0_8125) hrtimer_start(&nic_timer, ns_to_ktime(20000), HRTIMER_MODE_REL_HARD);
	irq_raise(fire);
	if (off == IMR_V2_CLEAR_REG_8125 && v == ALL) at(P_MASKED);
}

/* ---- Around the driver ---- */

/* The buffers that the driver has mapped for TX, when a case asks for it: every map needs an unmap of the same. */
static struct { dma_addr_t addr; u32 len; } maps[TXQ * NUM_TX_DESC];
static DEFINE_SPINLOCK(maps_lock);
static bool log_maps;
static u32 mapped(void)
{
	u32 i, n = 0;
	for (i = 0; i < ARRAY_SIZE(maps); i++) n += !!maps[i].len;
	return n;
}

static void log_map(dma_addr_t addr, u32 len, dma_addr_t new_addr, u32 new_len)
{
	unsigned long fl;
	u32 i;
	spin_lock_irqsave(&maps_lock, fl);
	for (i = 0; i < ARRAY_SIZE(maps) && (maps[i].len != len || (len && maps[i].addr != addr)); i++) ;
	if (i < ARRAY_SIZE(maps)) { maps[i].addr = new_addr; maps[i].len = new_len; }
	spin_unlock_irqrestore(&maps_lock, fl);
	if (i < ARRAY_SIZE(maps)) return;
	if (len) bad("unmap of %u bytes that are not mapped", len); else bad("too many buffers are mapped");
}

static u32 fail_map; /* n: the n-th mapping from now fails */
static bool fail_pad, fail_cow; /* the next padding or skb_cow_head() fails */
static u32 pad_frees; /* skbs that a failed padding would have freed */
static dma_addr_t h_map(struct device *d, void *p, size_t len, enum dma_data_direction dir)
{
	dma_addr_t addr;
	if (unlikely(fail_map) && !--fail_map) return DMA_MAPPING_ERROR;
	addr = dma_map_single_attrs(d, p, len, dir, 0);
	if (log_maps) log_map(0, 0, addr, len);
	return addr;
}

static void h_unmap(struct device *d, dma_addr_t addr, size_t len, enum dma_data_direction dir)
{
	if (log_maps && !len) bad("unmap of nothing");
	else if (log_maps) log_map(addr, len, 0, 0);
	dma_unmap_single_attrs(d, addr, len, dir, 0);
}

/* When the head of this skb moves, its old frags become a decoy page and lose the timestamp flag. */
static struct skb_shared_info *watch;
static skb_frag_t watch_frags[MAX_SKB_FRAGS];
static void head_moved(struct sk_buff *skb)
{
	u32 i;
	if (!watch || skb_shinfo(skb) == watch) return;
	memcpy(watch_frags, watch->frags, sizeof(watch_frags));
	for (i = 0; i < watch->nr_frags; i++) __skb_frag_set_page(&watch->frags[i], ZERO_PAGE(0));
	watch = NULL;
}

static int h_padto(struct sk_buff *skb, u32 len, bool free_on_error)
{
	int rc;
	if (fail_pad) { fail_pad = false; pad_frees += free_on_error; return -ENOMEM; }
	rc = __skb_put_padto(skb, len, free_on_error);
	head_moved(skb);
	return rc;
}

static int h_cow_head(struct sk_buff *skb, u32 headroom)
{
	int rc;
	if (fail_cow) { fail_cow = false; return -ENOMEM; }
	rc = skb_cow_head(skb, headroom);
	head_moved(skb);
	return rc;
}

/* The device sleeps from here until pci_enable_device(). */
static void h_sleep(void)
{
	at(P_SLEEP);
	WRITE_ONCE(polled, 0);
	touched = false;
	smp_store_release(&asleep, true);
	WRITE_ONCE(torn_down, true); /* a poll that suspend did not wait for goes on now */
}

static int wake_rc;
static int h_wake(void) { asleep = false; return wake_rc; }

/* The real free_netdev() comes at the end of the case. */
static bool board_freed, fw_released;
static void h_free_netdev(struct net_device *dev) { board_freed = true; }
void h_fw_release(struct rtl8125_fw *fw)
{
	fw_released = true;
	if (board_freed) bad("the firmware is released after free_netdev()");
}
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
static void tx_frags(struct sk_buff *skb, u32 id, u32 frags, u32 l)
{
	u32 i, k;
	for (i = 0; i < frags; i++, l += 8) {
		struct page *page = alloc_page(GFP_KERNEL | __GFP_NOFAIL);
		for (k = 0; k < l; k++) ((u8 *)page_address(page))[k] = pat(id, skb->len + k);
		skb_add_rx_frag(skb, i, page, 0, l, PAGE_SIZE);
	}
}

static struct sk_buff *tx_own(struct sk_buff *skb, u32 q, u32 id)
{
	skb->dev = fdev;
	skb_reset_mac_header(skb); skb_set_network_header(skb, ETH_HLEN);
	skb_shinfo(skb)->destructor_arg = (void *)(ulong)id;
	skb->destructor = tx_free;
	WRITE_ONCE(tx_sent[q], tx_sent[q] + 1);
	return skb;
}

/* mixed: every third frame has 1 to MAX_SKB_FRAGS fragments */
static struct sk_buff *tx_new(u32 q, bool mixed)
{
	u32 seq = tx_sent[q], id = q << 28 | seq, len = 60 + seq * 37 % 900, k;
	u32 frags = mixed && seq % 3 == 0 ? 1 + seq / 3 % MAX_SKB_FRAGS : 0;
	struct sk_buff *skb = alloc_skb(len, GFP_KERNEL | __GFP_NOFAIL);
	u8 *b = skb_put(skb, len);
	memset(b, 0xff, 6); memset(b + 6, 2, 6);
	put_unaligned_be16(PROTO, b + 12); put_unaligned_be32(id, b + 14);
	for (k = 18; k < len; k++) b[k] = pat(id, k);
	tx_frags(skb, id, frags, 50);
	skb->protocol = htons(PROTO);
	return tx_own(skb, q, id);
}

/* TCP over IPv4 unless a flag says otherwise. The source MAC address ends with the number of the frame. */
enum { V6 = 1, UDP = 2, PTP = 4, CSUM = 8, GSO = 16, VLAN = 32 };
static struct sk_buff *ip_new(u32 q, u32 flags, u32 data, u32 frags, u32 frag_len, u32 tailroom)
{
	u32 id = q << 28 | tx_sent[q], l4 = ETH_HLEN + (flags & V6 ? 40 : 20), len = l4 + (flags & UDP ? 8 : 20) + data, k;
	struct sk_buff *skb = alloc_skb(len + tailroom, GFP_KERNEL | __GFP_NOFAIL);
	u8 *b;
	skb_reserve(skb, skb_tailroom(skb) - len - tailroom);
	memset(skb->data + len, 0x5a, tailroom); /* padding must not send this */
	b = skb_put(skb, len);
	for (k = 0; k < len; k++) b[k] = pat(id, k);
	memset(b, 0xff, 6); memset(b + 6, 2, 2); put_unaligned_be32(id, b + 8);
	put_unaligned_be16(flags & V6 ? ETH_P_IPV6 : ETH_P_IP, b + 12);
	b[14] = flags & V6 ? 0x60 : 0x45;
	b[flags & V6 ? 20 : 23] = flags & UDP ? IPPROTO_UDP : IPPROTO_TCP;
	put_unaligned_be16(flags & PTP ? 319 : 5000, b + l4 + 2);
	tx_frags(skb, id, frags, frag_len);
	skb->protocol = flags & V6 ? htons(ETH_P_IPV6) : htons(ETH_P_IP);
	skb_set_transport_header(skb, l4);
	if (flags & (CSUM | GSO)) skb->ip_summed = CHECKSUM_PARTIAL;
	if (flags & GSO) {
		skb_shinfo(skb)->gso_size = 1000; skb_shinfo(skb)->gso_segs = 2;
		skb_shinfo(skb)->gso_type = flags & V6 ? SKB_GSO_TCPV6 : SKB_GSO_TCPV4;
	}
	if (flags & VLAN) __vlan_hwaccel_put_tag(skb, htons(ETH_P_8021Q), 0x123);
	return tx_own(skb, q, id);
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
	CHECK(WAIT((READ_ONCE(ftp->tx_ring[q].BeginHwDesCloPtr) & ptr_mask) == nic.tx[q].pos && !atomic_read(&polls), 1000), "TX queue %u: no poll after an interrupt", q);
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
		h_synchronize_irq(one ? 0 : LINK_VEC);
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
	u32 isr = READ_ONCE(*(one ? reg32(ISR0_8125) : &nic.isr)) & ftp->intr_mask;
	smp_rmb(); /* the handler masks before it acks */
	return !isr && !(~READ_ONCE(*(one ? reg32(IMR0_8125) : &nic.imr)) & ftp->intr_mask) && !atomic_read(&polls);
}
static void wait_idle(void)
{
	CHECK(WAIT(idle(), 1000), "the port does not become idle: IMR %08x ISR %08x", one ? *reg32(IMR0_8125) : nic.imr, one ? *reg32(ISR0_8125) : nic.isr);
}

/* More than a ring of frames through every queue. */
static void tx_traffic(const char *when);
static void traffic(const char *when)
{
	u32 q, i, ok;
	for (q = 0; q < nrx && !failed(); q++) {
		ok = rx_ok[q] + 300;
		for (i = 0; i < 300; i++) {
			if (!CHECK(WAIT(nic_rx(q), 200), "%s: RX queue %u is stuck", when, q)) return;
			nic_irq(q);
		}
		CHECK(WAIT(READ_ONCE(rx_ok[q]) == ok, 1000), "%s: RX queue %u lost %u frames", when, q, ok - rx_ok[q]);
	}
	tx_traffic(when);
}

static void tx_traffic(const char *when)
{
	u32 q, i, unsent;
	for (q = 0; q < ntx && !failed(); q++) {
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
	for (q = 0; q < nrx; q++) for (i = 0; i < NUM_RX_DESC; i++) {
		u32 st = le32_to_cpu(*rx_opts1(q, i));
		u64 a = le64_to_cpu(*rx_addr(q, i));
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
	for (q = 0; q < RXQ; q++) for (i = 0; i < NUM_RX_DESC; i++) n += *rx_addr(q, i) == RX_JUNK && !(le32_to_cpu(*rx_opts1(q, i)) & DescOwn);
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
	nic.link = true; netif_carrier_on(fdev);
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
	int rc;
	/* From the qdisc: it keeps the frame and sends it later. */
	fill(0);
	netif_tx_start_queue(txq_of(0));
	queue(0, false);
	CHECK(stopped(0) && !tx_log[0][tx_sent[0] - 1], "setup: the full ring takes the frame");
	complete_tx_done(0, ALL);
	WAIT(complete_tx(0, ALL), 1000);
	CHECK(WAIT(!left(0), 1000) && !atomic_read(&tx_unsent[0]), "the qdisc loses a frame that meets a full ring");
	/* From here past the qdisc. */
	for (late = 0; late < 2; late++) {
		fill(0);
		netif_tx_start_queue(txq_of(0)); /* a late restart let it through */
		if (!late) step[P_STOP] = complete_all_0;
		skb = tx_new(0, false);
		rc = xmit(skb, 0, false);
		/* The number: a header of the driver once redefined NETDEV_TX_BUSY. */
		if (!CHECK(rc == 0x10 && !tx_log[0][tx_sent[0] - 1], "a full ring returns %#x and does not leave the frame to the caller", rc)) return;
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
/* An empty ring at this index. */
static void seed(u32 q, u32 s)
{
	struct rtl8125_tx_ring *ring = &ftp->tx_ring[q];
	ring->cur_tx = ring->dirty_tx = s;
	ring->BeginHwDesCloPtr = nic.tx[q].pos = nic.tx[q].tail = s & ptr_mask;
}

/* The indexes wrap at 2^32 and the close pointer at 2^16. */
static void t5(void)
{
	static const u32 at[] = { 0xffffff00, 0xffffffff, 0x0000ff80, 0x7fffffc0 };
	u32 i, n, q;
	for (i = 0; i < 2 * ARRAY_SIZE(at); i++) {
		u32 s = at[i / 2], rounds;
		struct rtl8125_tx_ring *ring = &ftp->tx_ring[q = i & 1];
		seed(q, s);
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

/* ---- TX errors ---- */

static u32 cur(void) { return ftp->tx_ring[0].cur_tx; }
static struct TxDesc *tx_desc(u32 i) { return &ftp->tx_ring[0].TxDescArray[i % NUM_TX_DESC]; }

/* Send a frame that the driver has to drop, because this fails. From 0: the mapping of that fragment out of 5. */
enum { HEAD = -1, PAD = -2, COW = -3 };
static void lose_frame(int what)
{
	struct sk_buff *skb = what == PAD ? ip_new(0, UDP, 10, 0, 0, 0) : what == COW ? ip_new(0, V6 | GSO, 500, 0, 0, 0) : ip_new(0, 0, 100, 5, 100, 0);
	fail_map = what >= HEAD ? what + 2 : 0; fail_pad = what == PAD; fail_cow = what == COW;
	CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "a frame that cannot be sent stays with the caller");
	CHECK(!fail_map && !fail_pad && !fail_cow, "setup: nothing failed");
	fail_map = 0; fail_pad = fail_cow = false;
}

/* Lose a frame on an idle queue. Nothing of it may be left. */
static void lose_cleanly(const char *name, int what)
{
	struct rtl8125_tx_ring *ring = &ftp->tx_ring[0];
	struct dql *dql = &txq_of(0)->dql;
	u32 at = ring->cur_tx, seq = tx_sent[0], queued = dql->num_queued, i, n = 0;
	ulong dropped = fdev->stats.tx_dropped;
	memset(maps, 0, sizeof(maps)); log_maps = true;
	pad_frees = 0;
	lose_frame(what);
	CHECK(pad_frees + (tx_log[0][seq] & ~TX_SENT) == 1, "%s: the skb is freed %u times", name, pad_frees + (tx_log[0][seq] & ~TX_SENT));
	CHECK(fdev->stats.tx_dropped == dropped + 1, "%s: tx_dropped counts %lu", name, fdev->stats.tx_dropped - dropped);
	CHECK(ring->cur_tx == at, "%s: sent as %u descriptors, opts1 %08x", name, ring->cur_tx - at, le32_to_cpu(tx_desc(at)->opts1));
	CHECK(dql->num_queued == queued, "%s: BQL counts the frame", name);
	CHECK(!mapped(), "%s: %u buffers stay mapped", name, mapped());
	for (i = at; i < at + 6; i++) {
		struct TxDesc *d = tx_desc(i);
		struct ring_info *info = &ring->tx_skb[i % NUM_TX_DESC];
		n += info->len || info->skb || d->opts1 & ~cpu_to_le32(RingEnd) || d->opts2 || d->addr;
	}
	CHECK(!n, "%s: %u slots are not clean", name, n);
}

/* No memory to pad a short UDP frame. */
static void e1(void) { open_bql(0); lose_cleanly("padding", PAD); if (!failed()) traffic("after"); }
/* No memory to make the header of a TSO frame writable: do not send it without its TSO bits. */
static void e2(void) { open_bql(0); lose_cleanly("cow", COW); if (!failed()) traffic("after"); }

/* The mapping of the head or of a fragment fails, also across the end of the ring. */
static void e3(void)
{
	static const struct { const char *name; int what; u32 at; } t[] = {
		{ "head", HEAD, 10 }, { "head, wrap", HEAD, 253 }, { "last", 4, 10 }, { "last, wrap", 4, 253 },
		{ "middle", 2, 10 }, { "middle, wrap", 2, 253 }, { "first", 0, 10 }, { "first, wrap", 0, 253 },
	};
	u32 i;
	open_bql(0);
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		seed(0, t[i].at);
		lose_cleanly(t[i].name, t[i].what);
		if (cur() != t[i].at) return; /* the NIC would get the broken frame */
	}
	if (failed()) return;
	for (i = 0; i < 5; i++) send(0, true, false);
	link_down();
	check_empty("link-down", false);
	CHECK(!mapped(), "link-down: %u buffers stay mapped", mapped());
	restart();
}

/* A short UDP frame that the stack has not padded: the NIC gets all of it and zeros behind it. */
static void e4(void)
{
	static const struct { const char *name; u32 flags, data, frag, tailroom, want; bool clone; } t[] = {
		{ "tailroom", UDP, 10, 0, 64, 60 }, { "no tailroom", UDP, 10, 0, 0, 60 }, { "cloned", UDP, 10, 0, 64, 60, true },
		{ "nonlinear", UDP, 0, 10, 128, 60 }, { "PTP", UDP | PTP, 10, 0, 64, 81 }, { "PTP over IPv6", UDP | PTP | V6, 10, 0, 64, 101 },
	};
	u32 i, k;
	open_bql(0); log_maps = true;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		struct sk_buff *skb = ip_new(0, t[i].flags, t[i].data, !!t[i].frag, t[i].frag, t[i].tailroom), *orig = NULL;
		u32 at = cur(), len = skb->len, st;
		u8 want[128] = {}, *got;
		skb_copy_bits(skb, 0, want, len);
		if (t[i].clone) { orig = skb; skb = skb_clone(orig, GFP_KERNEL | __GFP_NOFAIL); skb->destructor = tx_free; orig->destructor = NULL; }
		CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "%s: BUSY", t[i].name);
		st = le32_to_cpu(tx_desc(at)->opts1); got = phys_to_virt(le64_to_cpu(tx_desc(at)->addr));
		CHECK(cur() == at + 1 && (st & ~RingEnd) == (DescOwn | FirstFrag | LastFrag | t[i].want),
		      "%s: %u descriptors, opts1 %08x, want %u bytes", t[i].name, cur() - at, st, t[i].want);
		CHECK(skb->len == t[i].want && !memcmp(got, want, min(st & 0xffff, t[i].want)), "%s: wrong bytes", t[i].name);
		for (k = 0; orig && k < t[i].tailroom; k++) CHECK(skb_tail_pointer(orig)[k] == 0x5a, "%s: padded in the shared buffer", t[i].name);
		complete_tx_done(0, ALL);
		CHECK(!left(0) && !mapped(), "%s: %u skbs and %u mappings left", t[i].name, left(0), mapped());
		kfree_skb(orig);
	}
	if (!failed()) tx_traffic("after");
}

/* A lost frame ends a batch: the frames before it must not wait for the next one. */
static void e5(void)
{
	static const int what[] = { HEAD, 4, 0, PAD, COW };
	u32 i, k;
	open_bql(0);
	seed(0, 0x1fffe); /* the tail register of the RTL8125B has 16 bits */
	for (i = 0; i < ARRAY_SIZE(what); i++) {
		if (i >= 2 && failed()) return; /* without the fix the others go out as broken frames */
		for (k = 0; k < 3; k++) send(0, false, true);
		CHECK(((cur() - nic.tx[0].tail) & ptr_mask) == 3, "setup: the batch does not wait");
		lose_frame(what[i]);
		CHECK(nic.tx[0].tail == (cur() & ptr_mask), "%s: %u frames wait for the doorbell",
		      what[i] == HEAD ? "head" : what[i] == PAD ? "padding" : what[i] == COW ? "cow" : what[i] ? "last" : "first", (cur() - nic.tx[0].tail) & ptr_mask);
		send(0, false, false);
		complete_tx_done(0, ALL);
		CHECK(!left(0), "%u skbs left", left(0));
	}
	if (!failed()) tx_traffic("after");
}

/* A lost frame on an idle queue rings no doorbell. */
static void e6(void)
{
	u32 n;
	open_bql(0);
	seed(0, 0x12340);
	n = tail_writes;
	lose_frame(HEAD); lose_frame(4);
	CHECK(tail_writes == n, "%u writes to the tail register", tail_writes - n);
	tx_traffic("after");
}

/* skb_cow_head() or the padding moves the head: its old skb_shared_info is no longer ours. */
static void e7(void)
{
	u32 i, k;
	open_bql(0);
	ftp->hwtstamp_config.tx_type = HWTSTAMP_TX_ON;
	*(u8 *)reg32(PTP_ISR_8125) = PTP_ISR_TOK; /* the timestamp is ready */
	for (i = 0; i < 2; i++) {
		const char *name = i ? "padding" : "cow";
		struct sk_buff *orig = i ? ip_new(0, UDP | PTP, 0, 1, 10, 0) : ip_new(0, V6 | GSO, 100, 3, 200, 0), *skb = skb_clone(orig, GFP_KERNEL | __GFP_NOFAIL);
		struct skb_shared_info *old = skb_shinfo(orig), *new;
		u32 at = cur(), want = i ? 1 : 4, n = 0;
		skb->destructor = tx_free; orig->destructor = NULL;
		old->tx_flags = SKBTX_HW_TSTAMP;
		watch = old;
		CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "%s: BUSY", name);
		new = skb_shinfo(skb);
		if (!CHECK(!watch && new != old, "setup: %s: the head did not move", name)) { watch = NULL; return; }
		CHECK(cur() - at == want, "%s: %u descriptors, want %u", name, cur() - at, want);
		for (k = 0; k + 1 < want; k++) n += le64_to_cpu(tx_desc(at + 1 + k)->addr) != virt_to_phys(skb_frag_address(&new->frags[k]));
		CHECK(!n, "%s: %u fragments come from the old head", name, n);
		CHECK(new->tx_flags & SKBTX_IN_PROGRESS && !(old->tx_flags & SKBTX_IN_PROGRESS), "%s: SKBTX_IN_PROGRESS goes to the old head", name);
		CHECK(WAIT(!READ_ONCE(ftp->ptp_tx_skb), 1000), "setup: no timestamp");
		complete_tx_done(0, ALL);
		CHECK(WAIT(!left(0), 1000), "%s: %u skbs left", name, left(0));
		memcpy(old->frags, watch_frags, sizeof(*watch_frags) * old->nr_frags);
		kfree_skb(orig);
	}
	if (!failed()) traffic("after");
}

/* The descriptors of normal frames, bit by bit. The numbers are worked out by hand from the bit layout. */
static void e8(void)
{
	static const struct { const char *name; u32 flags, frags, opts1, opts2; } t[] = {
		{ "TCP", 0, 0, 0x80000000, 0 }, { "TCP, 1 fragment", 0, 1, 0x80000000, 0 }, { "TCP, 17 fragments", 0, 17, 0x80000000, 0 },
		{ "TSOv4", GSO, 2, 0x84880000, 0x0fa00000 }, { "TSOv6", GSO | V6, 2, 0x82d80000, 0x0fa00000 },
		{ "TCP checksum", CSUM, 1, 0x80000000, 0x60880000 }, { "TCPv6 checksum", CSUM | V6, 1, 0x80000000, 0x50d80000 },
		{ "UDP checksum", CSUM | UDP, 0, 0x80000000, 0xa0880000 }, { "UDPv6 checksum", CSUM | UDP | V6, 0, 0x80000000, 0x90d80000 },
		{ "VLAN", VLAN, 0, 0x80000000, 0x00022301 }, { "long UDP", UDP, 0, 0x80000000, 0 },
	};
	u32 i, k;
	open_bql(0); log_maps = true;
	seed(0, 240);
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		struct sk_buff *skb = ip_new(0, t[i].flags, 300, t[i].frags, 100, 0);
		u32 at = cur(), queued = txq_of(0)->dql.num_queued, head = skb_headlen(skb), writes = tail_writes;
		void *data = skb->data;
		CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "%s: BUSY", t[i].name);
		CHECK(cur() == at + 1 + t[i].frags && nic.tx[0].tail == cur() && tail_writes == writes + 1, "%s: cur_tx or the doorbell is wrong", t[i].name);
		CHECK(txq_of(0)->dql.num_queued == queued + skb->len, "%s: BQL is wrong", t[i].name);
		for (k = 0; k <= t[i].frags; k++) {
			struct TxDesc *d = tx_desc(at + k);
			u32 want = t[i].opts1 | (k ? 100 + 8 * (k - 1) : head) | (k ? 0 : 1 << 29) | (k == t[i].frags ? 1 << 28 : 0) | ((at + k) % 256 == 255 ? 1 << 30 : 0);
			void *p = k ? skb_frag_address(&skb_shinfo(skb)->frags[k - 1]) : data;
			CHECK(le32_to_cpu(d->opts1) == want && le32_to_cpu(d->opts2) == t[i].opts2 && le64_to_cpu(d->addr) == virt_to_phys(p),
			      "%s: descriptor %u is %08x %08x, want %08x %08x", t[i].name, k, le32_to_cpu(d->opts1), le32_to_cpu(d->opts2), want, t[i].opts2);
		}
		complete_tx_done(0, ALL);
		CHECK(!left(0) && !mapped(), "%s: %u skbs and %u mappings left", t[i].name, left(0), mapped());
	}
}

/* ---- The TX close pointer ---- */

static void poll_tx(u32 q)
{
	WRITE_ONCE(polled, 0);
	nic_irq(TX_VEC(q));
	CHECK(WAIT(READ_ONCE(polled) & BIT(TX_VEC(q)) && !atomic_read(&polls), 1000), "setup: no poll");
}

/* The NIC is off the bus for two polls while it still has 20 frames. Then it is back. */
static void lose_bus(const char *name, u32 at)
{
	struct rtl8125_tx_ring *ring = &ftp->tx_ring[0];
	u32 i, freed;
	seed(0, at);
	for (i = 0; i < 20; i++) send(0, false, false);
	freed = atomic_read(&tx_freed[0]);
	WRITE_ONCE(dead, true);
	poll_tx(0); poll_tx(0);
	CHECK(atomic_read(&tx_freed[0]) == freed, "%s: %u skbs freed that the NIC still has", name, atomic_read(&tx_freed[0]) - freed);
	CHECK(ring->dirty_tx == at && ring->BeginHwDesCloPtr == (at & ptr_mask), "%s: dirty_tx moved by %u, the close pointer is %08x", name, ring->dirty_tx - at, ring->BeginHwDesCloPtr);
	WRITE_ONCE(dead, false);
	if (failed()) return;
	complete_tx_done(0, ALL);
	CHECK(!left(0) && ring->dirty_tx == at + 20, "%s: %u skbs left", name, left(0));
}

/* All ones is no close pointer when TxConfig is all ones too: more than the frames in flight, or a possible number of them. */
static void c1(void)
{
	open_bql(0);
	lose_bus("inside", 0xfff8);
	lose_bus("above", 0x100);
	if (failed()) return;
	fill(0);
	complete_tx_done(0, ALL);
	traffic("after");
}

/* 0xffff from a living NIC is a normal pointer, and an idle queue that rests there costs no extra read. */
static void c2(void)
{
	u32 i, n;
	open_bql(0);
	seed(0, 0xfff0);
	for (i = 0; i < 15; i++) send(0, false, false);
	complete_tx_done(0, ALL);
	CHECK(!left(0) && ftp->tx_ring[0].BeginHwDesCloPtr == 0xffff, "%u skbs left at %x", left(0), ftp->tx_ring[0].BeginHwDesCloPtr);
	wait_idle();
	n = txconfig_reads;
	poll_tx(0); poll_tx(0); wait_idle();
	CHECK(txconfig_reads == n, "%u reads of TxConfig on an idle queue", txconfig_reads - n);
	traffic("after");
}

/* The same as C1 for a 32-bit pointer. A driver without the check walks 1000 slots, not 2^31. */
static void c3(void)
{
	open_bql(0);
	lose_bus("inside", 0x7ffffff8);
	lose_bus("above", 0x7fffffff - 1000);
	if (failed()) return;
	fill(0);
	complete_tx_done(0, ALL);
	tx_traffic("after");
}

/* A NIC that is off the bus with a full ring comes back after the TX timeout. */
static void c4(void)
{
	fill(0);
	WRITE_ONCE(dead, true);
	poll_tx(0);
	rtl8125_tx_timeout(fdev, 0); flush_delayed_work(&ftp->reset_task);
	WRITE_ONCE(dead, false);
	if (!failed()) restart();
}

/* ---- RX buffers ---- */

/* The CPU may have dirty cache lines of a new buffer. They must be gone before the NIC writes. */
static void d1(void) { CHECK(!unsynced, "%u of %u RX buffers are mapped without a device sync", unsynced, RXQ * NUM_RX_DESC); }

/* The first write of each kind of descriptor: the address, the size and DescOwn, no other byte. */
static void d2a(void)
{
	static const struct { u32 type, version; } t[] = { { RX_DESC_RING_TYPE_1, 1 }, { RX_DESC_RING_TYPE_3, 3 }, { RX_DESC_RING_TYPE_4, 4 } };
	const u32 type = ftp->RxDescType;
	u32 i;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		__le32 got[10] __aligned(8) = {}, want[10] __aligned(8) = {};
		u32 v = t[i].version;
		want[rxd[v].opts1] = cpu_to_le32(0x80003fff);
		want[rxd[v].addr] = cpu_to_le32(0x55667788); want[rxd[v].addr + 1] = cpu_to_le32(0x11223344);
		ftp->RxDescType = t[i].type;
		rtl8125_map_and_mark_to_asic(ftp, (struct RxDesc *)got, 0x1122334455667788);
		CHECK(!memcmp(got, want, sizeof(got)), "V%u: %*ph", v, 32, got);
	}
	ftp->RxDescType = type;
}

/* A NIC with V4 descriptors gets the address of every buffer. */
static void d2b(void) { check_rx_ring("open", false); if (!failed()) traffic("after"); }

/* ---- Suspend and removal ---- */

static void suspend(void) { CHECK(!rtl8125_suspend(&pci->dev), "suspend fails"); }
static int resume(void) { return rtl8125_resume(&pci->dev); }
static void shut(void) { rtnl_lock(); dev_close(fdev); rtnl_unlock(); }
static void reopen(void) { rtnl_lock(); CHECK(!dev_open(fdev, NULL), "open fails"); rtnl_unlock(); }
static void revive(const char *when) { if (failed()) return; settle(); link_up(); traffic(when); }

/* Until here the NIC could still read the frames that it has not sent. */
static void w1_clear_master(void) { CHECK(left(0) >= 2 && mapped() == left(0), "%u TX buffers mapped and %u skbs left before pci_clear_master()", mapped(), left(0)); }

/* What must hold when the device goes to sleep. */
static void w1_sleep(void)
{
	CHECK(!mapped(), "asleep with %u TX buffers mapped", mapped());
	CHECK(!nic.imr, "asleep with interrupts enabled: %08x", nic.imr);
	CHECK(!cur() && !ftp->tx_ring[0].dirty_tx && !left(0), "asleep with TX indexes %u and %u and %u skbs", cur(), ftp->tx_ring[0].dirty_tx, left(0));
	CHECK(!atomic_read(&polls), "asleep while a poll runs");
}

/* Suspend waits for a running poll, and after it nothing touches the device. */
static void w1(void)
{
	u32 i;
	log_maps = true;
	for (i = 0; i < 5; i++) send(0, false, false);
	nic_tx(0, 3);
	if (!hold(TX_VEC(0), P_CLOSE_PTR)) return;
	step[P_CLEAR_MASTER] = w1_clear_master;
	step[P_SLEEP] = w1_sleep;
	suspend();
	poll_over();
	msleep(50);
	CHECK(!polled, "polls after suspend: %08lx", polled);
	CHECK(!touched, "register access while the device sleeps");
	CHECK(!resume(), "resume fails");
	revive("resume");
}

/* Frames that come right after resume wait for the link. The reset of resume must not drop them. */
static void w2(void)
{
	u32 q, i, n = 0, first[TXQ];
	link_down(); link_up(); /* linkwatch has just run, so it leaves the qdisc alone for a second */
	fill(0);
	suspend();
	memcpy(first, tx_sent, sizeof(first));
	CHECK(!resume(), "resume fails");
	for (q = 0; q < TXQ; q++) for (i = 0; i < 10; i++) queue(q, false);
	CHECK(rcu_access_pointer(txq_of(0)->qdisc) != &noop_qdisc, "setup: the qdisc is gone");
	settle(); link_up();
	for (i = 0; i < 100 && (left(0) || left(1)); i++) { complete_tx(0, ALL); complete_tx(1, ALL); msleep(5); }
	for (q = 0; q < TXQ; q++) for (i = first[q]; i < tx_sent[q]; i++) n += !(tx_log[q][i] & TX_SENT);
	CHECK(!n, "%u of 20 frames after resume are not sent", n);
	if (!failed()) traffic("after");
}

/* Every other order of suspend, resume, close and open ends, and the port works after it. */
static void w3(void)
{
	suspend(); shut(); resume(); reopen(); revive("closed while suspended");
	suspend(); suspend(); resume(); revive("suspended twice");
	shut(); suspend(); resume(); reopen(); revive("suspended while closed");
	suspend(); wake_rc = -EIO;
	CHECK(resume() == -EIO, "resume hides the error of pci_enable_device()");
	wake_rc = 0; shut(); reopen(); revive("failed resume");
	if (failed()) return;
	/* The PHY kept the link for wake-on-LAN: it comes back without an interrupt. */
	ftp->wol_opts = WAKE_PHY; ftp->wol_enabled = WOL_ENABLED;
	suspend();
	nic.phy[(0xA400 + 2 * MII_BMSR) / 2] |= BMSR_ANEGCOMPLETE; nic.phy[0xA438 / 2] = ftp->sw_ram_code_ver;
	resume(); settle();
	CHECK(carrier(), "ResumeNoSpeedChange: carrier off");
	revive("ResumeNoSpeedChange");
}

/* Close gets RTNL before suspend, which has already begun. */
static DECLARE_COMPLETION(w4_done);
static int w4_suspend(void *unused) { suspend(); kthread_complete_and_exit(&w4_done, 0); }
static void w4(void)
{
	struct task_struct *t;
	rtnl_lock();
	t = kthread_run(w4_suspend, NULL, "suspend");
	if (!CHECK(!IS_ERR(t), "setup: no thread")) { rtnl_unlock(); return; }
	msleep(50);
	dev_close(fdev);
	rtnl_unlock();
	if (!CHECK(wait_for_completion_timeout(&w4_done, 10 * HZ), "suspend hangs")) { __module_get(THIS_MODULE); return; }
	resume(); reopen(); revive("after");
}

/* The writes since trace_start(), against those of the driver before the fixes of #653. After an intended
 * change load the module with trace=1 on both drivers, compare the writes, and take the new numbers from the message.
 */
static void trace_start(void) { trace_n = 0; trace_crc = ~0; tracing = true; }
static void trace_end(const char *what, u32 n, u32 crc)
{
	tracing = false;
	CHECK(trace_n == n && trace_crc == crc, "%s: %u register writes %08x, want %u %08x", what, trace_n, trace_crc, n, crc);
}

/* Suspend powers the NIC down with the same register writes as before. */
static void w5(void)
{
	static const struct { const char *name; bool wol, link; u32 n, crc; } t[] = {
		{ "link up", false, true, 23, 0x1b90a07a }, { "link down", false, false, 23, 0x1b90a07a },
		{ "WoL, link up", true, true, 34, 0x136d9905 }, { "WoL, link down", true, false, 46, 0xe4d15511 },
	};
	u32 i;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		ftp->wol_opts = t[i].wol ? WAKE_PHY | WAKE_MAGIC : 0; ftp->wol_enabled = t[i].wol ? WOL_ENABLED : WOL_DISABLED;
		if (!t[i].link) link_down();
		step[P_CLEAR_MASTER] = trace_start;
		suspend();
		trace_end(t[i].name, t[i].n, t[i].crc);
		resume(); settle(); link_up();
	}
	if (!failed()) traffic("after");
}

/* Removal releases the firmware while the private data still exists. */
static void m1(void)
{
	rtnl_lock(); netdev_rx_handler_unregister(fdev); rtnl_unlock();
	if (!ftp->rtl_fw) ftp->rtl_fw = kzalloc(sizeof(*ftp->rtl_fw), GFP_KERNEL | __GFP_NOFAIL);
	rtl8125_remove(pci);
	CHECK(fw_released && board_freed && !ftp->rtl_fw, "the firmware or the net_device is not released");
	CHECK(!atomic_read(&rx_pages), "%d RX buffers leak", atomic_read(&rx_pages));
}

/* ---- Interrupts ---- */

/* RTL8125B with one vector: the link change comes as LinkChg in ISR0. */
static void i1(void)
{
	timer_on = true;
	CHECK(RTL_R32(ftp, IMR0_8125) & LinkChg, "no link interrupt after open: IMR0 %08lx", RTL_R32(ftp, IMR0_8125));
	if (failed()) return;
	link_up(); traffic("link-up");
	if (failed()) return;
	link_down(); link_up(); traffic("second link-up");
}

/* Open finds the link up. A poll that ends while open arms the link interrupt must keep the mask it sets. */
static void i2_hold(void) { WRITE_ONCE(held, true); CHECK(WAIT(READ_ONCE(released), 3000), "setup: the poll is not released"); WRITE_ONCE(held, false); }
static void i2_poll_ends(void) { WRITE_ONCE(released, true); wait_idle(); }
static void i2_poll_starts(void)
{
	step[P_ALLOC] = i2_hold;
	nic_rx(0); nic_irq(0);
	if (poll_held()) step[P_IMR0_READ] = i2_poll_ends;
}
static void i2(void)
{
	timer_on = true;
	shut();
	WRITE_ONCE(nic.link, true);
	rtl8125_set_flag(ftp, ResumeNoSpeedChange);
	step[P_IMR0_READ] = i2_poll_starts;
	reopen();
	step[P_IMR0_READ] = NULL;
	CHECK(carrier(), "setup: no link after open");
	CHECK(*reg32(IMR0_8125) == ftp->intr_mask, "open leaves the mask %08x, want %08x", *reg32(IMR0_8125), ftp->intr_mask);
	if (!failed()) { settle(); traffic("after"); }
}

/* With one vector RSS is off, and the RTL8125BP must not use V4 descriptors. */
static void i3(void)
{
	bool v4 = RTL_R8(ftp, 0xd8) & BIT(1);
	timer_on = true;
	CHECK(v4 == (ftp->RxDescType == RX_DESC_RING_TYPE_4), "the NIC uses V%u descriptors, the driver type %02x", v4 ? 4 : 1, ftp->RxDescType);
	if (!failed()) { link_up(); traffic("link-up"); }
}

/* Link-down waits for the handler of a single vector that comes just before the mask. */
static void i4_handler(void)
{
	u32 r = resets;
	WRITE_ONCE(held, true);
	WAIT(READ_ONCE(resets) != r, 50);
	CHECK(READ_ONCE(resets) == r, "chip reset under a running interrupt handler");
	WRITE_ONCE(held, false);
}
static void i4_late(void) { step[P_HANDLER] = i4_handler; irq_raise(1); CHECK(WAIT(READ_ONCE(held), 1000), "setup: no handler"); released = true; }
static void i4_arm(void) { step[P_IMR0_OFF] = i4_late; }
static void i4(void)
{
	link_up();
	step[P_CARRIER_OFF] = i4_arm;
	link_down();
	CHECK(released, "setup: no interrupt before the mask");
	timer_on = true;
	if (!failed()) restart();
}

/* With enough vectors open, link-up and link-down write the same registers as before. */
static void i5(void)
{
	CHECK(ftp->LinkChgShift == 21, "LinkChgShift %u", ftp->LinkChgShift);
	link_down(); shut();
	trace_start(); reopen(); trace_end("open", 318, 0x16e60a49);
	trace_start(); link_up(); trace_end("link-up", 197, 0xc398999f);
	trace_start(); link_down(); trace_end("link-down", 21, 0xd35a1675);
	if (!failed()) restart();
}

/* With one vector the link interrupt also polls. Such a poll, just before it writes IMR0, must not undo the mask of link-up. */
static void i6(void)
{
	u32 ok = rx_ok[0];
	timer_on = true;
	if (!CHECK(*reg32(IMR0_8125) & LinkChg, "no link interrupt after open: IMR0 %08x", *reg32(IMR0_8125))) return;
	WRITE_ONCE(nic.link, true);
	if (!hold(LINK_VEC, P_TCTR0)) return;
	settle();
	poll_over();
	CHECK(carrier(), "carrier off after link-up");
	CHECK(WAIT(idle(), 1000), "link-up leaves IMR0 %08x, want %08x", *reg32(IMR0_8125), ftp->intr_mask);
	nic_rx(0); nic_irq(0);
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == ok + 1, 1000), "a frame after link-up is not received");
	if (!failed()) traffic("after");
}

/* The chip and the number of vectors: by default a RTL8125B with 32. */
static const struct test_case { const char *name; void (*run)(void); u32 mcfg, nvecs; } cases[] = {
	{ "L1", l1 }, { "L2", l2 }, { "L3", l3 }, { "L4a", l4a }, { "L4b", l4b }, { "L4c", l4c }, { "L5", l5 }, { "L6", l6 }, { "L6b", l6b }, { "L7", l7 },
	{ "L8", l8 }, { "L9", l9 }, { "L10", l10 }, { "L11", l11 }, { "L12", l12 }, { "L13", l13, CFG_METHOD_3, 1 }, { "L14", l14 },
	{ "T1", t1 }, { "T2", t2 }, { "T3", t3 }, { "T4", t4 }, { "T5", t5 }, { "T6", t6 },
	{ "P1", p1 }, { "P2", p2 }, { "P3", p3 },
	{ "E1", e1 }, { "E2", e2 }, { "E3", e3 }, { "E4", e4 }, { "E5", e5 }, { "E5b", e5, CFG_METHOD_8 }, { "E6", e6 }, { "E6b", e6, CFG_METHOD_8 },
	{ "E7", e7 }, { "E8", e8 },
	{ "C1", c1 }, { "C2", c2 }, { "C3", c3, CFG_METHOD_8 }, { "C4", c4 },
	{ "D1", d1 }, { "D2a", d2a }, { "D2b", d2b, CFG_METHOD_8 },
	{ "W1", w1 }, { "W2", w2 }, { "W3", w3 }, { "W4", w4 }, { "W5", w5 }, { "M1", m1 },
	{ "I1", i1, CFG_METHOD_5, 1 }, { "I2", i2, CFG_METHOD_3, 1 }, { "I3", i3, CFG_METHOD_8, 1 }, { "I4", i4, CFG_METHOD_3, 1 },
	{ "I5a", i5 }, { "I5b", i5, CFG_METHOD_5, 22 }, { "I6a", i6, CFG_METHOD_3, 1 }, { "I6b", i6, CFG_METHOD_5, 1 },
};

/* What rtl8125_init_board() and rtl8125_probe() do, without PCI. */
static int setup(const struct test_case *c)
{
	const u32 mcfg = c->mcfg ?: CFG_METHOD_5, nvecs = c->nvecs ?: 32;
	u32 i, q;
	int rc;
	one = nvecs == 1; bp = mcfg == CFG_METHOD_8;
	if (one) nrx = ntx = 1;
	ptr_mask = bp ? ALL : U16_MAX;
	rxfmt = !bp ? 3 : one ? 1 : 4;
	hrtimer_init(&nic_timer, CLOCK_MONOTONIC, HRTIMER_MODE_REL_HARD); nic_timer.function = nic_timeout;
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
	ftp->mcfg = mcfg;
	ftp->irq_nvecs = nvecs;
	pci_set_drvdata(pci, fdev);
	spin_lock_init(&ftp->phy_lock);
	rtl8125_init_software_variable(fdev);
	if (ftp->HwCurrIsrVer != (one ? 1 : bp ? 4 : 2) || ftp->num_rx_rings != nrx || ftp->num_tx_rings != ntx ||
	    ftp->RxDescType != (rxfmt == 1 ? RX_DESC_RING_TYPE_1 : rxfmt == 3 ? RX_DESC_RING_TYPE_3 : RX_DESC_RING_TYPE_4) ||
	    (!one && ftp->LinkChgShift != LINK_VEC)) return -EINVAL;
	fdev->netdev_ops = &rtl8125_netdev_ops;
	fdev->watchdog_timeo = RTL8125_TX_TIMEOUT;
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
	if (one) return 0;
	for (q = 0; q < RXQ; q++) for (i = 0; i < NUM_RX_DESC; i++) snap[q][i] = le64_to_cpu(*rx_addr(q, i));
	if (!bp) check_rx_ring("open", true); /* D2b does it for the other chip */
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
	hrtimer_cancel(&nic_timer);
	CHECK(!log_maps || !mapped(), "close: %u TX buffers stay mapped", mapped());
	if (fdev) { kfree((void __force *)ftp->mmio_addr); free_netdev(fdev); }
	if (pdev) platform_device_unregister(pdev);
	kfree(pci);
	for (q = 0; q < TXQ; q++) vfree(tx_log[q]);
}
static DECLARE_COMPLETION(finished);
static int run_case(void *arg)
{
	const struct test_case *c = arg;
	int rc = setup(c);
	if (rc) bad("setup: %d", rc);
	if (!failed()) c->run();
	teardown();
	kthread_complete_and_exit(&finished, 0); /* the module may go away now */
}
static int __init h_init(void)
{
	struct task_struct *t;
	u32 i;
	for (i = 0; i < ARRAY_SIZE(cases) && strcmp(cases[i].name, test); i++) ;
	if (i == ARRAY_SIZE(cases) || num_online_cpus() < 4) return -EINVAL;
	t = kthread_run_on_cpu(run_case, (void *)&cases[i], CASE_CPU, "rings%u");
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
