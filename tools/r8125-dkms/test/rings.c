// Runs the real open, link, reset, MTU, TX, timestamp, polling and suspend code against a model of the RTL8125.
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
#include <linux/swiotlb.h>
#include <linux/xarray.h>
#include <linux/uaccess.h>
#include <linux/ptp_clock_kernel.h>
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
	P_SLEEP, P_CLEAR_MASTER, P_IMR0_READ, P_IMR0_OFF, P_HANDLER, P_TCTR0, P_NAPI_OFF, P_DETACH, P_PTP_ISR, P_PTP_CTRL, P_DUMP, P_IRQ_OFF, P_SYNCED, POINTS };
static void at(enum point p);
static bool no_memory; /* the page allocator fails */
static u32 fail_page, fail_rx_map; /* n: the n-th RX page or its mapping from now fails */
static bool no_clock; /* ptp_clock_register() fails */
static bool master; /* the NIC may do DMA */
static struct { int enabled, regions, bars; } board; /* what a probe has to give back */
static void __iomem *bar;
static u32 h_read(const volatile void __iomem *addr, u32 size);
static void h_write(u32 v, volatile void __iomem *addr, u32 size);
static dma_addr_t h_mapped(struct device *d, struct page *page, size_t len, ulong attrs, dma_addr_t addr);
static void h_unmap_page(struct device *d, dma_addr_t addr, size_t len, enum dma_data_direction dir, ulong attrs);
static void h_udelay(ulong us);
static int h_csum_help(struct sk_buff *skb);
static void h_schedule_work(struct work_struct *w);
static void h_tstamp(struct sk_buff *skb, struct skb_shared_hwtstamps *hw);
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
#define dev_alloc_pages(o) (no_memory || (fail_page && !--fail_page) ? NULL : dev_alloc_pages(o))
#ifdef ENABLE_LARGE_PAGES
#define alloc_pages_node(n, gfp, o) (no_memory || (fail_page && !--fail_page) ? NULL : alloc_pages_node(n, gfp, o))
#endif
#define dma_map_page_attrs(d, p, o, l, dir, attrs) h_mapped(d, p, l, attrs, dma_map_page_attrs(d, p, o, l, dir, attrs))
#define dma_unmap_page_attrs(d, a, l, dir, attrs) h_unmap_page(d, a, l, dir, attrs)
#undef udelay
#define udelay(us) h_udelay(us)
#define skb_checksum_help(s) h_csum_help(s)
#define schedule_work(w) h_schedule_work(w)
#define skb_tstamp_tx(s, hw) h_tstamp(s, hw)
#define ptp_clock_register(info, d) (no_clock ? ERR_PTR(-ENOMEM) : ptp_clock_register(info, d))
/* The case is no user process: its ioctl passes a kernel pointer. */
#define copy_from_user(to, from, n) ({ memcpy(to, (const void __force *)(from), n); 0; })
#define copy_to_user(to, from, n) ({ memcpy((void __force *)(to), from, n); 0; })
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
#define netif_device_detach(d) do { netif_device_detach(d); at(P_DETACH); } while (0)
#define netif_get_num_default_rss_queues() 4 /* as on rock5bp */
#define pci_request_irq(pdev, v, fn, thread, arg, ...) h_request_irq(v, fn, arg)
#define pci_free_irq(pdev, v, arg) h_request_irq(v, NULL, NULL)
#define pci_irq_vector(pdev, v) ((int)(v) + 1)
#define synchronize_irq(irq) h_synchronize_irq((irq) - 1)
#define disable_irq(irq) do { } while (0)
#define enable_irq(irq) do { } while (0)
#define pci_set_master(pdev) (master = true)
#define pci_clear_master(pdev) do { at(P_CLEAR_MASTER); master = false; } while (0)
#define pci_enable_device(pdev) h_wake()
#define pci_prepare_to_sleep(pdev) h_sleep()
#define pci_disable_device(pdev) (board.enabled--)
#define pci_save_state(pdev) do { } while (0)
#define pci_restore_state(pdev) do { } while (0)
#define pci_enable_wake(pdev, state, on) do { } while (0)
#define pci_free_irq_vectors(pdev) do { } while (0)
#define pci_request_regions(pdev, name) (board.regions++, 0)
#define pci_release_regions(pdev) (board.regions--)
#undef pci_set_mwi
#define pci_set_mwi(pdev) 0
#define pci_clear_mwi(pdev) do { } while (0)
#define pci_find_capability(pdev, cap) 0
#define dma_set_mask(d, mask) 0
#define dma_set_coherent_mask(d, mask) 0
#define ioremap(addr, len) (board.bars++, bar)
#define iounmap(addr) ((void)(addr), board.bars--)
#undef devm_netdev_alloc_pcpu_stats
#define devm_netdev_alloc_pcpu_stats(d, type) NULL /* only the probe of O3 comes here */
#define free_netdev(d) h_free_netdev(d)
#define rtl8125_fw_release_firmware(fw) h_fw_release(fw)
#undef module_init
#undef module_exit
#define module_init(x)
#define module_exit(x)
#include "r8125_real.c"
#include "r8125_ptp_real.c"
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
#undef netif_device_detach
#undef dma_unmap_page_attrs
#undef udelay
#define udelay(us) __udelay(us)
#undef skb_checksum_help
#undef schedule_work
#undef dma_set_mask
#undef dma_set_coherent_mask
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
static bool one, bp; /* a single vector; RTL8125BP and D: other vectors and 32-bit TX pointers */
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
static bool late_tails, ptp_frames; /* RX: the last 32 bytes come late; a timestamp in the next descriptor */
static u32 stamps, stamp_seq; /* timestamps given to the stack, and the last: whose it is, */
static ktime_t stamp_time; /* and the time */
static bool strict; /* check every map, unmap and free of an RX buffer */
static u32 bad_unmaps, bad_frees, early_frees; /* wrong address or size; no RX page or still mapped; the NIC may still write */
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
static u32 reg_reads, reg_writes, refused; /* refused: interrupts of the NIC that the handler answered with IRQ_NONE */
static unsigned long irqs_held; /* the vectors that are requested */
static u32 fail_irq = UINT_MAX; /* this vector is refused */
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

/* What the NIC finds at a DMA address, NULL: nothing. A wrong address must not crash the VM. */
static u8 *bus_mem(u64 addr)
{
	phys_addr_t phys = dma_to_phys(&pdev->dev, addr);
	return pfn_valid(PHYS_PFN(phys)) ? phys_to_virt(phys) : NULL;
}

/* One mapping per RX buffer, or per ring: MAKEFLAGS=ENABLE_LARGE_PAGES=y run.sh ... (not for B1c) */
#ifdef ENABLE_LARGE_PAGES
#define RX_PER_RING 1
#define RX_MAP_SIZE RX_BUFFER_ALLOC_SIZE(ftp)
#define RX_BASE(addr) round_down(addr, (u64)RX_MAP_SIZE)
#else
#define RX_PER_RING NUM_RX_DESC
#define RX_MAP_SIZE RX_BUF_SIZE
#define RX_BASE(addr) (addr)
#endif
/* The page of every RX mapping, by its DMA address. page_private(): that address | RX_MAPPED, or RX_UNMAPPED. */
#define RX_MAPPED 1ul
#define RX_UNMAPPED 3ul
static DEFINE_XARRAY(rx_bufs);
static struct page *refused_page; /* its mapping failed */
static struct page *rx_page(u64 addr) { return xa_load(&rx_bufs, RX_BASE(addr) >> IO_TLB_SHIFT); }
static bool is_rx_page(u64 addr) { struct page *p = rx_page(addr); return p && page_private(p) == (RX_BASE(addr) | RX_MAPPED); }

static dma_addr_t h_mapped(struct device *d, struct page *page, size_t len, ulong attrs, dma_addr_t addr)
{
	if (dma_mapping_error(d, addr)) return addr;
	if (fail_rx_map && !--fail_rx_map) {
		dma_unmap_page_attrs(d, addr, len, DMA_FROM_DEVICE, attrs);
		refused_page = page;
		return DMA_MAPPING_ERROR;
	}
	unsynced += !!(attrs & DMA_ATTR_SKIP_CPU_SYNC);
	set_page_private(page, addr | RX_MAPPED);
	if (xa_err(xa_store(&rx_bufs, addr >> IO_TLB_SHIFT, page, GFP_KERNEL))) bad("setup: no memory");
	atomic_inc(&rx_pages);
	return addr;
}
static void h_unmap_page(struct device *d, dma_addr_t addr, size_t len, enum dma_data_direction dir, ulong attrs)
{
	struct page *page = rx_page(addr);
	/* Nobody could undo a wrong unmap, so it is only counted. */
	if (!page || page_private(page) != (addr | RX_MAPPED) || len != RX_MAP_SIZE || dir != DMA_FROM_DEVICE) { bad_unmaps++; return; }
	set_page_private(page, addr | RX_UNMAPPED);
	dma_unmap_page_attrs(d, addr, len, dir, attrs);
}
static void h_free_pages(struct page *page, u32 order)
{
	unsigned long fl, addr = pfn_valid(page_to_pfn(page)) ? page_private(page) & ~3ul : 0;
	if (page == refused_page) { refused_page = NULL; __free_pages(page, order); return; }
	if (!addr || rx_page(addr) != page) { bad_frees++; return; } /* a real free would destroy the VM */
	early_frees += master;
	if (is_rx_page(addr)) {
		bad_frees++;
		dma_unmap_page_attrs(&pdev->dev, addr, RX_MAP_SIZE, DMA_FROM_DEVICE, DMA_ATTR_SKIP_CPU_SYNC);
	}
	spin_lock_irqsave(&nic.lock, fl); /* the NIC does not write to a freed buffer, it reports it */
	set_page_private(page, 0);
	spin_unlock_irqrestore(&nic.lock, fl);
	xa_erase(&rx_bufs, addr >> IO_TLB_SHIFT);
	atomic_dec(&rx_pages);
	__free_pages(page, order);
}
/* With no buffer in use: every one had one unmap with its address and size, then one free. */
static void rx_books(const char *when)
{
	CHECK(!bad_unmaps && !bad_frees, "%s: %u wrong unmaps, %u wrong frees", when, bad_unmaps, bad_frees);
	CHECK(xa_empty(&rx_bufs), "%s: %d RX buffers leak", when, atomic_read(&rx_pages));
}
/* Nothing that the driver leaked may stay behind in the VM. */
static void rx_sweep(void)
{
	struct page *page;
	ulong i;
	xa_for_each(&rx_bufs, i, page) h_free_pages(page, get_order(RX_MAP_SIZE));
	xa_destroy(&rx_bufs);
}

static u32 *reg32(u32 off) { return (u32 *)((u8 __force *)ftp->mmio_addr + off); }

static bool nic_asserted(void) { return !one || *reg32(ISR0_8125) & *reg32(IMR0_8125); }

/* An MSI-X message: a real hard interrupt on the CPU of the vector. */
static void irq_run(void *info)
{
	u32 v = (long)info;
	bool ours;
	link_irqs += v == LINK_VEC;
	clear_bit(v, &irqs_pending);
	/* Asserted before and after the handler: the interrupt was ours and comes again. Before it alone, another CPU may
	 * have acked it; after it alone, it is a new event. */
	ours = nic_asserted();
	if (irq_fn[v] && irq_fn[v](v + 1, irq_arg[v]) == IRQ_NONE) refused += ours && nic_asserted();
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
static int h_request_irq(u32 v, irq_handler_t fn, void *arg)
{
	if (fn && v == fail_irq) return -EBUSY;
	if (!CHECK(!fn == !!test_bit(v, &irqs_held), fn ? "a vector is requested twice" : "a vector is freed without a request: kernel WARNING")) return 0;
	change_bit(v, &irqs_held);
	irq_arg[v] = arg; WRITE_ONCE(irq_fn[v], fn);
	return 0;
}
/* Like the real one it never returns too early: what the handler uses is freed next. */
static void h_synchronize_irq(u32 v)
{
	/* synchronize_irq(0) waits for nothing. I4 shows what that does to a single vector. */
	if (v == ALL) { CHECK(one, "synchronize_irq() of a vector that is not set"); return; }
	while (!CHECK(WAIT(!atomic_read_acquire(&irqs[v]), 1000), "vector %u: the handler does not end", v)) ;
	at(P_SYNCED);
}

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

/* A late frame gets its last bytes when the driver waits for them. */
static u8 *late_at, late_bytes[32];
static void h_udelay(ulong us)
{
	u8 *b = READ_ONCE(late_at) ? xchg(&late_at, NULL) : NULL;
	if (b) memcpy(b, late_bytes, sizeof(late_bytes));
	__udelay(us);
}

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
	b = bus_mem(addr);
	memcpy(b, fdev->dev_addr, 6); memset(b + 6, 2, 6);
	put_unaligned_be16(PROTO, b + 12); put_unaligned_be32(id, b + 14);
	for (i = 18; i < len; i++) b[i] = pat(id, i);
	put_unaligned_le32(~crc32_le(~0, b, len), b + len);
	if (late_tails) {
		b += len + 4 - sizeof(late_bytes);
		memcpy(late_bytes, b, sizeof(late_bytes)); memset(b, 0xaa, sizeof(late_bytes));
		WRITE_ONCE(late_at, b);
	}
	d[rxd[rxfmt].opts2] = 0;
	dma_wmb();
	if (ptp_frames) { /* V3 only. The buffer of the second descriptor stays unused. */
		u32 next = ++nic.rx_pos[q] % NUM_RX_DESC;
		*rx_addr(q, next) = RX_JUNK;
		WRITE_ONCE(*rx_opts1(q, next), cpu_to_le32(RXDESC_TYPE_PTP << 26 | rxd[rxfmt].whole | (next == NUM_RX_DESC - 1 ? RingEnd : 0)));
		dma_wmb();
	}
	WRITE_ONCE(d[rxd[rxfmt].opts1], cpu_to_le32((len + 4) | rxd[rxfmt].whole | (st & RingEnd) | (ptp_frames ? RXDESC_TYPE_NEXT << 26 : 0)));
	nic.rx_pos[q]++;
	ok = true;
out:
	spin_unlock_irqrestore(&nic.lock, fl);
	return ok;
}

/* The time at which the NIC sends a PTP frame goes to the next of four registers. Then comes the event. */
static ktime_t sent_at(u32 seq) { return ktime_set(1000 + seq, 7 * seq + 1); }
static void nic_stamp(u32 seq)
{
	struct timespec64 ts = ktime_to_timespec64(sent_at(seq));
	u16 *next = (u16 *)reg32(0x2032), n = *next >> 10 & 3, *t = &nic.mac[(PTP_EGRESS_TIME_BASE_NS_8125 + n * 16) / 2];
	t[0] = ts.tv_nsec; t[1] = ts.tv_nsec >> 16;
	t[2] = ts.tv_sec; t[3] = ts.tv_sec >> 16; t[4] = 0;
	*next = (*next & ~0xc00) | ((n + 1) & 3) << 10;
	*(u8 *)reg32(PTP_ISR_8125) |= PTP_ISR_TOK;
}

/* Send one frame. Its descriptors and its payload must be right. The case checks the payload of an IP frame. */
static bool nic_tx_frame(u32 q)
{
	u32 st, len, k, id = 0, off = 0, seq, pos = nic.tx[q].pos;
	bool ip = false, ptp = false;
	do {
		u32 i = pos % NUM_TX_DESC;
		struct TxDesc *d = &ftp->tx_ring[q].TxDescArray[i];
		u64 addr;
		u8 *b;
		st = le32_to_cpu(READ_ONCE(d->opts1));
		dma_rmb();
		addr = le64_to_cpu(d->addr); len = st & 0xffff;
		if (pos == nic.tx[q].tail || !(st & DescOwn) || !(st & FirstFrag) != !!off || !(st & RingEnd) != (i != NUM_TX_DESC - 1) ||
		    !len || !(b = bus_mem(addr))) {
			bad("TX queue %u: descriptor %u is wrong: opts1 %08x", q, i, st);
			return false;
		}
		if (!off) {
			ip = get_unaligned_be16(b + 12) != PROTO; id = get_unaligned_be32(b + (ip ? 8 : 14));
			ptp = ip && len > 37 && b[23] == IPPROTO_UDP && get_unaligned_be16(b + 36) == 319;
		}
		for (k = off ? 0 : 18; !ip && k < len && b[k] == pat(id, off + k); k++) ;
		if (!ip && k < len) { bad("TX queue %u: a frame is damaged", q); return false; }
		off += len; pos = (pos + 1) & ptr_mask;
	} while (!(st & LastFrag));
	seq = id & 0xfffffff;
	if (id >> 28 != q || seq < nic.tx_next[q] || seq >= READ_ONCE(tx_sent[q])) { bad("TX queue %u: frame %u after %u", q, seq, nic.tx_next[q]); return false; }
	nic.tx_next[q] = seq + 1;
	tx_log[q][seq] |= TX_SENT;
	if (ptp && *(u16 *)reg32(PTP_CTRL_8125)) nic_stamp(seq);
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
	if (off < 8 || (off & ~0xff) == PTP_CTRL_8125 || (off >= RSS_KEY_8125 && off < RSS_KEY_8125 + RTL8125_RSS_KEY_SIZE) || (off & ~7) == TDSAR_Q0_LOW_8125 ||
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
	reg_reads++;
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
	if (off == CounterAddrHigh) at(P_DUMP);
	if (asleep) touched = true;
	reg_writes++;
	if (READ_ONCE(dead)) return;
	if (size < 4) v &= BIT(8 * size) - 1;
	if (tracing) trace_write(off, size, v);
	if (one && off == IMR0_8125 && !v && !in_interrupt()) at(P_IMR0_OFF);
	if (one && off == IMR0_8125 && !v && in_hardirq()) at(P_IRQ_OFF);
	if (off == TCTR0_8125) at(P_TCTR0);
	if (off == PTP_ISR_8125) at(P_PTP_ISR);
	if (off == PTP_CTRL_8125) at(P_PTP_CTRL);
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
	case PTP_ISR_8125: v = *reg & ~v; break;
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
static bool fail_pad, fail_cow, fail_sum; /* the next padding, skb_cow_head() or skb_checksum_help() fails */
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
	if (!CHECK(len <= 256, "a frame of %u bytes is padded to %u", skb->len, len)) return -ENOMEM;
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

static int h_csum_help(struct sk_buff *skb)
{
	if (fail_sum) { fail_sum = false; return -ENOMEM; }
	return skb_checksum_help(skb);
}

/* The real one would warn and never run the work again. */
static void h_schedule_work(struct work_struct *w)
{
	if (CHECK(w->func, "a worker that was never initialised is scheduled")) schedule_work(w);
}

static void h_tstamp(struct sk_buff *skb, struct skb_shared_hwtstamps *hw)
{
	stamp_seq = (ulong)skb_shinfo(skb)->destructor_arg & 0xfffffff;
	stamp_time = hw->hwtstamp;
	smp_store_release(&stamps, stamps + 1);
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
static int h_wake(void) { asleep = false; board.enabled += !wake_rc; return wake_rc; }

/* The real free_netdev() comes at the end of the case. */
static bool board_freed, fw_released;
static u32 netdevs_freed; /* of the probe that O3 runs */
static void h_free_netdev(struct net_device *dev)
{
	if (dev == fdev) board_freed = true;
	else { netdevs_freed++; free_netdev(dev); }
}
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
	at(P_NAPI_OFF);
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
	skb->csum_start = skb_headroom(skb) + l4; skb->csum_offset = flags & UDP ? 6 : 16;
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
		struct rtl8125_rx_ring *ring = &ftp->rx_ring[q];
		own += !(st & DescOwn);
		end += !(st & RingEnd) != (i != NUM_RX_DESC - 1);
		addr += !is_rx_page(a) || a != GetRxBufferDmaPhyAddr(ring, i) || (same && a != snap[q][i]);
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
/* net_tx_action() has no barrier after it clears __QDISC_STATE_SCHED, so on arm64 the kernel can lose the run of a qdisc (homelab
 * #663): the queue is on, the ring is empty, and pfifo_fast has MISSED set without SCHED. Forgive that once per case. If the driver
 * does not wake the queue, MISSED is clear.
 */
static bool qdisc_lost(u32 q)
{
	static bool once;
	const ulong state = READ_ONCE(txq_of(q)->qdisc->state);
	if (once || netif_xmit_stopped(txq_of(q)) || ftp->tx_ring[q].cur_tx != ftp->tx_ring[q].dirty_tx ||
	    !(state & BIT(__QDISC_STATE_MISSED)) || state & BIT(__QDISC_STATE_SCHED)) return false;
	once = true;
	pr_info("rings: the kernel lost the run of qdisc %u\n", q);
	local_bh_disable(); netif_schedule_queue(txq_of(q)); local_bh_enable();
	return true;
}
/* The senders end first: the NIC still has to send their frames. */
static void stop(void)
{
	u32 i;
	for (i = 1; i <= TXQ; i++) if (threads[i]) {
		kthread_stop(threads[i]); threads[i] = NULL;
		CHECK(WAIT(!left(i - 1), 3000) || (qdisc_lost(i - 1) && WAIT(!left(i - 1), 3000)), "TX queue %u keeps %u skbs", i - 1, left(i - 1));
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
	CHECK(atomic_read(&rx_pages) == RXQ * RX_PER_RING, "%d RX buffers", atomic_read(&rx_pages));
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
		CHECK(WAIT(atomic_read(&tx_freed[q]) != n, 3000) || (qdisc_lost(q) && WAIT(atomic_read(&tx_freed[q]) != n, 3000)), "TX queue %u stalls: %u skbs left", q, left(q));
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
enum { HEAD = -1, PAD = -2, COW = -3, SUM = -4, PAD_SUM = -5, PAD_ICMP = -6 };
static struct sk_buff *fragment_new(u8 proto, u32 data, u32 flags);
static void lose_frame(int what)
{
	struct sk_buff *skb = what == PAD ? ip_new(0, UDP, 10, 0, 0, 0) : what == COW ? ip_new(0, V6 | GSO, 500, 0, 0, 0) :
		what == SUM || what == PAD_SUM ? ip_new(0, CSUM | UDP | PTP, 10, 0, 0, 0) :
		what == PAD_ICMP ? fragment_new(IPPROTO_ICMP, 8, 0) : ip_new(0, 0, 100, 5, 100, 0);
	fail_map = what >= HEAD ? what + 2 : 0; fail_pad = what == PAD || what == PAD_SUM || what == PAD_ICMP;
	fail_cow = what == COW; fail_sum = what == SUM;
	CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "a frame that cannot be sent stays with the caller");
	CHECK(!fail_map && !fail_pad && !fail_cow && !fail_sum, "setup: nothing failed");
	fail_map = 0; fail_pad = fail_cow = fail_sum = false;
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

static void lose_in_batch(const char *name, int what)
{
	u32 k;
	for (k = 0; k < 3; k++) send(0, false, true);
	CHECK(((cur() - nic.tx[0].tail) & ptr_mask) == 3, "setup: the batch does not wait");
	lose_frame(what);
	CHECK(nic.tx[0].tail == (cur() & ptr_mask), "%s: %u frames wait for the doorbell", name, (cur() - nic.tx[0].tail) & ptr_mask);
}
/* A lost frame ends a batch: the frames before it must not wait for the next one. */
static void e5(void)
{
	static const int what[] = { HEAD, 4, 0, PAD, COW };
	u32 i;
	open_bql(0);
	seed(0, 0x1fffe); /* the tail register of the RTL8125B has 16 bits */
	for (i = 0; i < ARRAY_SIZE(what); i++) {
		if (i >= 2 && failed()) return; /* without the fix the others go out as broken frames */
		lose_in_batch(what[i] == HEAD ? "head" : what[i] == PAD ? "padding" : what[i] == COW ? "cow" : what[i] ? "last" : "first", what[i]);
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
	for (i = 0; i < 2; i++) {
		const char *name = i ? "padding" : "cow";
		struct sk_buff *orig = i ? ip_new(0, UDP | PTP, 0, 1, 10, 0) : ip_new(0, V6 | GSO, 100, 3, 200, 0), *skb = skb_clone(orig, GFP_KERNEL | __GFP_NOFAIL);
		struct skb_shared_info *old = skb_shinfo(orig), *new;
		u32 at = cur(), want = i ? 1 : 4, n = 0;
		skb->destructor = tx_free; orig->destructor = NULL;
		*(u8 *)reg32(PTP_ISR_8125) = PTP_ISR_TOK; /* the timestamp is ready */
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
static void d1(void) { CHECK(!unsynced, "%u of %u RX buffers are mapped without a device sync", unsynced, RXQ * RX_PER_RING); }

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
	/* linkwatch handles a lost link at most once a second. After it has done so here, it leaves the qdisc alone when
	 * suspend takes the carrier down. */
	link_down(); CHECK(WAIT(rcu_access_pointer(txq_of(0)->qdisc) == &noop_qdisc, 3000), "setup: linkwatch does not run"); link_up();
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

/* ---- TX timestamps ---- */
#define STAMP_ON (struct hwtstamp_config){ .tx_type = HWTSTAMP_TX_ON, .rx_filter = HWTSTAMP_FILTER_PTP_V2_EVENT }
#define STAMP_RX (struct hwtstamp_config){ .rx_filter = HWTSTAMP_FILTER_PTP_V2_EVENT }
#define STAMP_OFF (struct hwtstamp_config){}
/* SIOCSHWTSTAMP or SIOCGHWTSTAMP */
static int stamp_ioctl(int cmd, struct hwtstamp_config *c)
{
	struct ifreq ifr = { .ifr_data = (void __user *)c };
	int rc;
	rtnl_lock(); rc = fdev->netdev_ops->ndo_eth_ioctl(fdev, &ifr, cmd); rtnl_unlock();
	return rc;
}
static void stamp_set(struct hwtstamp_config c) { CHECK(!stamp_ioctl(SIOCSHWTSTAMP, &c), "SIOCSHWTSTAMP fails"); }
/* Turn it on, also when the driver only thinks that it is on. */
static void stamp_restart(void) { stamp_set(STAMP_OFF); stamp_set(STAMP_ON); }
static bool stamp_taken(void) { return test_bit(__RTL8125_PTP_TX_IN_PROGRESS, &ftp->ptp_state); }

/* A PTP frame that asks for a timestamp. False: the driver does not promise one. */
static bool stamp_send(void)
{
	struct sk_buff *skb = ip_new(0, UDP | PTP, 100, 0, 0, 64);
	skb_shinfo(skb)->tx_flags = SKBTX_HW_TSTAMP;
	CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "a PTP frame: BUSY");
	return skb_shinfo(skb)->tx_flags & SKBTX_IN_PROGRESS;
}
/* Send such a frame: it gets its own timestamp, soon. */
static void stamp_works(const char *when)
{
	u32 seq = tx_sent[0], n = stamps;
	bool taken = stamp_send();
	complete_tx_done(0, ALL);
	if (CHECK(WAIT(smp_load_acquire(&stamps) != n, 500), "%s: no timestamp%s", when, taken ? "" : ", the request is ignored"))
		CHECK(stamps == n + 1 && stamp_seq == seq && stamp_time == sent_at(seq), "%s: a wrong timestamp", when);
	CHECK(WAIT(!left(0) && !stamp_taken(), 500), "%s: %u skbs left, the bit is %u", when, left(0), stamp_taken());
}
/* Undo what the driver left behind. */
static bool stamp_clean(void)
{
	bool clean = !work_busy(&ftp->ptp_tx_work) && !ftp->ptp_tx_skb && !stamp_taken();
	if (ftp->ptp_tx_work.func) cancel_work_sync(&ftp->ptp_tx_work);
	kfree_skb(ftp->ptp_tx_skb); ftp->ptp_tx_skb = NULL;
	clear_bit(__RTL8125_PTP_TX_IN_PROGRESS, &ftp->ptp_state);
	return clean;
}

/* A request while timestamping is off, or on for received frames only, must not block the later ones. */
static void f1(void)
{
	u32 i, skipped;
	for (i = 0; i < 2; i++) {
		const char *name = i ? "after a request with RX only" : "after a request while off";
		stamp_set(i ? STAMP_RX : STAMP_OFF);
		skipped = ftp->tx_hwtstamp_skipped;
		CHECK(!stamp_send(), "a timestamp is promised while off");
		complete_tx_done(0, ALL);
		CHECK(ftp->tx_hwtstamp_skipped == skipped + 1 && !stamps, "tx_hwtstamp_skipped counts %u", ftp->tx_hwtstamp_skipped - skipped);
		stamp_set(STAMP_ON);
		stamp_works(name);
		stamp_works("the next one");
		stamp_clean(); stamps = 0;
	}
}

static void via_reset(void) { rtl8125_tx_timeout(fdev, 0); flush_delayed_work(&ftp->reset_task); }
static void via_mtu_1400(void) { set_mtu(1400, "MTU"); }
static void via_reopen(void) { shut(); reopen(); }
static void via_resume(void) { suspend(); CHECK(!resume(), "resume fails"); }

/* The TX ring is emptied before the NIC has sent the frame. Its timestamp never comes: do not wait for it. */
static void f2(void)
{
	static const struct { const char *name; void (*stop)(void); } t[] = {
		{ "close", shut }, { "suspend", suspend }, { "reset", via_reset }, { "link-down", link_down }, { "MTU", via_mtu_1400 } };
	u32 i, seq;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		stamp_restart();
		seq = tx_sent[0]; stamps = 0;
		CHECK(stamp_send() && stamp_taken() && ftp->ptp_tx_skb, "setup: %s: no request", t[i].name);
		t[i].stop();
		CHECK(tx_log[0][seq] == 1 && !work_busy(&ftp->ptp_tx_work) && !stamp_taken() && !stamps, "%s: frame freed %u times, worker %u, bit %u",
		      t[i].name, tx_log[0][seq] & ~TX_SENT, work_busy(&ftp->ptp_tx_work), stamp_taken());
		stamp_clean();
		if (t[i].stop == suspend) { msleep(20); CHECK(!touched, "register access while the device sleeps"); CHECK(!resume(), "resume fails"); }
		if (t[i].stop == shut) reopen();
		settle(); link_up();
		stamp_restart();
		stamp_works(t[i].name);
		CHECK(tx_log[0][seq] == 1, "%s: the frame is sent or freed again", t[i].name);
	}
}

/* SIOCGHWTSTAMP tells what the NIC does, and the same SIOCSHWTSTAMP turns timestamping on again. */
static void f3(void)
{
	static const struct { const char *name; void (*restart)(void); bool keeps; } t[] = {
		{ "reopen", via_reopen }, { "reset", via_reset }, { "resume", via_resume }, { "link flap", link_down, true }, { "MTU", via_mtu_1400, true } };
	u32 i;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		struct hwtstamp_config c = {};
		u16 *ctrl = (u16 *)reg32(PTP_CTRL_8125);
		stamp_restart();
		CHECK(*ctrl, "setup: SIOCSHWTSTAMP does nothing");
		t[i].restart(); settle(); link_up();
		CHECK(!stamp_ioctl(SIOCGHWTSTAMP, &c), "SIOCGHWTSTAMP fails");
		CHECK(!!c.tx_type == !!*ctrl && !!c.rx_filter == !!*ctrl, "%s: SIOCGHWTSTAMP says %d %d, PTP_CTRL is %04x", t[i].name, c.tx_type, c.rx_filter, *ctrl);
		if (t[i].keeps) CHECK(*ctrl, "%s: timestamping is off", t[i].name);
		stamp_set(STAMP_ON);
		if (CHECK(*ctrl, "%s: SIOCSHWTSTAMP does not turn it on again", t[i].name)) stamp_works(t[i].name);
	}
}

/* Without a PTP clock a frame can still ask for a timestamp. The first open after the probe. */
static void f4(void)
{
	shut();
	memset(&ftp->ptp_tx_work, 0, sizeof(ftp->ptp_tx_work));
	no_clock = true; reopen(); no_clock = false;
	CHECK(!ftp->ptp_clock, "setup: there is a clock");
	settle(); link_up();
	stamp_set(STAMP_ON);
	stamp_works("no clock");
	stamp_clean();
	stamp_send();
	shut();
	CHECK(!left(0), "close: %u skbs left", left(0));
	CHECK(stamp_clean(), "close: a request is still pending");
	reopen(); settle(); link_up();
	stamp_restart();
	stamp_works("with a clock");
}

/* A timeout, and the next request as soon as the driver takes one: its timestamp must survive the clean-up. */
static bool f5_taken, f5_over;
static void f5_next(void) { f5_taken = stamp_send(); nic_tx(0, ALL); smp_store_release(&f5_over, true); }
static void f5(void)
{
	stamp_set(STAMP_ON);
	CHECK(stamp_send(), "setup: no request");
	step[P_PTP_ISR] = f5_next;
	WRITE_ONCE(ftp->ptp_tx_start, jiffies - 16 * HZ);
	CHECK(WAIT(smp_load_acquire(&f5_over), 1000) && ftp->tx_hwtstamp_timeouts == 1, "setup: no timeout");
	if (f5_taken) CHECK(WAIT(READ_ONCE(stamps), 500), "the timeout destroys the timestamp of the next frame");
	else CHECK(WAIT(!stamp_taken() && !(*(u8 *)reg32(PTP_ISR_8125) & PTP_ISR_TOK), 500), "the timeout leaves the event of the old frame");
	nic_irq(TX_VEC(0));
	CHECK(WAIT(!left(0), 500), "%u skbs left", left(0));
	stamp_clean();
	stamp_works("after a timeout");
}

/* ---- Short frames ---- */
/* The first IP fragment or a whole frame that ends after data bytes of the layer above IPv4. */
static struct sk_buff *fragment_new(u8 proto, u32 data, u32 flags)
{
	struct sk_buff *skb = ip_new(0, UDP | flags, 64, 0, 0, 64);
	__skb_trim(skb, ETH_HLEN + 20 + data);
	skb->data[23] = proto;
	return skb;
}
static struct sk_buff *ether_new(u16 type, u32 data)
{
	struct sk_buff *skb = fragment_new(0, 0, 0);
	__skb_trim(skb, ETH_HLEN + data);
	put_unaligned_be16(type, skb->data + 12); skb->protocol = htons(type);
	skb->transport_header = (typeof(skb->transport_header))~0U;
	return skb;
}
/* As from an AF_PACKET TX ring: only the Ethernet header is linear. */
static struct sk_buff *eth_linear(struct sk_buff *skb)
{
	struct page *page = alloc_page(GFP_KERNEL | __GFP_NOFAIL);
	u32 len = skb->len - ETH_HLEN;
	memset(page_address(page), 0x5a, PAGE_SIZE);
	skb_copy_bits(skb, ETH_HLEN, page_address(page), len);
	memset(skb->data + ETH_HLEN, 0x5a, len); /* nobody may look for the headers there */
	__skb_trim(skb, ETH_HLEN); skb_add_rx_frag(skb, 0, page, 0, len, PAGE_SIZE);
	return skb;
}
/* The NIC gets want bytes with these offload bits: the frame, with zeros behind it. Without the bits the checksum
 * is that of the software. A clone (tcpdump) sees no change. */
static void short_frame(const char *name, struct sk_buff *skb, bool clone, u32 want, u32 offload)
{
	const u32 at = cur(), len = skb->len, queued = txq_of(0)->dql.num_queued;
	const ulong bytes = fdev->stats.tx_bytes;
	const u32 opts2 = offload | (skb_vlan_tag_present(skb) ? TxVlanTag | swab16(skb_vlan_tag_get(skb)) : 0);
	static u8 before[256], expect[256], sent[256];
	struct sk_buff *orig = NULL;
	u32 i, n = 0, other = 0;
	memset(before, 0, sizeof(before)); memset(sent, 0, sizeof(sent));
	skb_copy_bits(skb, 0, before, len);
	memcpy(expect, before, sizeof(expect));
	if (skb->ip_summed == CHECKSUM_PARTIAL && !offload) {
		u32 l4 = skb_checksum_start_offset(skb);
		put_unaligned(csum_fold(skb_checksum(skb, l4, len - l4, 0)) ?: CSUM_MANGLED_0, (__sum16 *)(expect + l4 + skb->csum_offset));
	}
	if (clone) { orig = skb; skb = skb_clone(orig, GFP_KERNEL | __GFP_NOFAIL); skb->destructor = tx_free; orig->destructor = NULL; }
	CHECK(xmit(skb, 0, false) == NETDEV_TX_OK, "%s: BUSY", name);
	for (i = at; i != cur(); i++) {
		u32 l = le32_to_cpu(tx_desc(i)->opts1) & 0xffff;
		if (n + l <= sizeof(sent)) memcpy(sent + n, bus_mem(le64_to_cpu(tx_desc(i)->addr)), l);
		n += l; other += le32_to_cpu(tx_desc(i)->opts2) != opts2;
	}
	if (CHECK(n == want, "%s: %u bytes, want %u", name, n, want)) CHECK(!memcmp(sent, expect, sizeof(sent)), "%s: wrong bytes", name);
	CHECK(!other, "%s: opts2 %08x, want %08x", name, le32_to_cpu(tx_desc(at)->opts2), opts2);
	CHECK(txq_of(0)->dql.num_queued == queued + n, "%s: BQL is wrong", name);
	if (orig) {
		skb_copy_bits(orig, 0, sent, len);
		CHECK(orig->len == len && !memcmp(sent, before, len) && (skb_is_nonlinear(orig) || skb_tail_pointer(orig)[0]), "%s: the clone changes", name);
	}
	complete_tx_done(0, ALL);
	CHECK(fdev->stats.tx_bytes == bytes + n, "%s: tx_bytes counts %lu", name, fdev->stats.tx_bytes - bytes);
	CHECK(!left(0) && !mapped(), "%s: %u skbs and %u mappings left", name, left(0), mapped());
	kfree_skb(orig);
}

/* Every frame without checksum offload has at least 60 bytes, not only UDP. */
static void s1(void)
{
	static const char *const how[] = { "", ", clone", ", nonlinear", ", nonlinear clone", ", VLAN" };
	u32 kind, i;
	open_bql(0); log_maps = true;
	for (kind = 0; kind < 6; kind++) for (i = 0; i < ARRAY_SIZE(how); i++) {
		static const char *const names[] = { "TCP fragment", "ICMP fragment", "UDP fragment", "ARP", "LLDP", "header only" };
		char name[48];
		struct sk_buff *skb = kind == 0 ? fragment_new(IPPROTO_TCP, 5, 0) : kind == 1 ? fragment_new(IPPROTO_ICMP, 1, 0) :
			kind == 2 ? fragment_new(IPPROTO_UDP, 1, 0) : kind == 3 ? ether_new(ETH_P_ARP, 28) : kind == 4 ? ether_new(ETH_P_LLDP, 45) : ether_new(ETH_P_LLDP, 1);
		snprintf(name, sizeof(name), "%s%s", names[kind], how[i]);
		if (i == 2 || i == 3) skb = eth_linear(skb);
		if (i == 4) __vlan_hwaccel_put_tag(skb, htons(ETH_P_8021Q), 0x123);
		short_frame(name, skb, i == 1 || i == 3, 60, 0);
	}
}

/* PTP ports: 47 bytes from the UDP header on, with the checksum of the software. */
static void s2(void)
{
	static const struct { const char *name; u32 flags, data, frag; bool clone; } t[] = {
		{ "PTP", 0, 10 }, { "PTP, 46", 0, 38 }, { "PTP, empty", 0, 0 }, { "PTP, odd", 0, 11 }, { "PTP, VLAN", VLAN, 10 }, { "PTP, clone", 0, 10, 0, true },
		{ "PTP, nonlinear", 0, 0, 20 }, { "PTP, nonlinear clone", 0, 4, 9, true },
		{ "PTP over IPv6", V6, 10 }, { "PTP over IPv6, 46", V6, 38 }, { "PTP over IPv6, nonlinear, VLAN", V6 | VLAN, 0, 20 }, { "PTP over IPv6, clone", V6, 10, 0, true } };
	u32 i, k;
	open_bql(0); log_maps = true;
	for (i = 0; i < ARRAY_SIZE(t); i++) for (k = 0; k < 3; k++) {
		static const char *const how[] = { "", ", port 320", ", sum 0" };
		struct sk_buff *skb = ip_new(0, CSUM | UDP | PTP | t[i].flags, t[i].data, !!t[i].frag, t[i].frag, 64);
		u32 l4 = skb_checksum_start_offset(skb);
		__sum16 *sum = (__sum16 *)(skb->data + l4 + 6);
		char name[64];
		snprintf(name, sizeof(name), "%s%s", t[i].name, how[k]);
		if (k == 1) put_unaligned_be16(320, skb->data + l4 + 2);
		/* The sum of the pseudo header that makes the checksum 0, which means "none": the frame needs 0xffff. */
		if (k == 2) { *sum = 0; *sum = csum_fold(skb_checksum(skb, l4, skb->len - l4, 0)); }
		short_frame(name, skb, t[i].clone, l4 + 47, 0);
	}
}

/* What the NIC takes as it is, bit by bit as before the change. */
static void s3(void)
{
	static const struct { const char *name; u32 flags, data, frag, want, offload; } t[] = {
		{ "UDP, 10 bytes", CSUM | UDP, 10, 0, 52, 0xa0880000 }, { "UDP, empty", CSUM | UDP, 0, 0, 42, 0xa0880000 },
		{ "UDP, nonlinear", CSUM | UDP, 0, 10, 52, 0xa0880000 }, { "UDP, VLAN", CSUM | UDP | VLAN, 10, 0, 52, 0xa0880000 },
		{ "UDPv6", CSUM | UDP | V6, 1, 0, 63, 0x90d80000 }, { "TCP ACK", CSUM, 0, 0, 54, 0x60880000 }, { "TCP ACK, VLAN", CSUM | VLAN, 0, 0, 54, 0x60880000 },
		{ "TCPv6 ACK", CSUM | V6, 0, 0, 74, 0x50d80000 }, { "PTP, 47", CSUM | UDP | PTP, 39, 0, 81, 0xa0880000 },
		{ "PTPv6, 47", CSUM | UDP | PTP | V6, 39, 0, 101, 0x90d80000 }, { "PTP, nonlinear, 47", CSUM | UDP | PTP, 0, 39, 81, 0xa0880000 },
		{ "UDP, no offload", UDP, 18, 0, 60, 0 }, { "PTP, no offload", UDP | PTP, 39, 0, 81, 0 }, { "TCP, no offload", 0, 6, 0, 60, 0 },
		{ "TCP, no offload, nonlinear", 0, 0, 6, 60, 0 },
		/* Only the RTL8125A and B pad these. */
		{ "PTP, 18", CSUM | UDP | PTP, 10, 0, 52, 0xa0880000 }, { "PTPv6, 18", CSUM | UDP | PTP | V6, 10, 0, 72, 0x90d80000 } };
	u32 i;
	if (one) { timer_on = true; link_up(); }
	open_bql(0); log_maps = true;
	for (i = 0; i < ARRAY_SIZE(t) - (bp ? 0 : 2); i++)
		short_frame(t[i].name, ip_new(0, t[i].flags, t[i].data, !!t[i].frag, t[i].frag, 64), i & 1, t[i].want, t[i].offload);
}

/* A frame from a tunnel can have its transport header outside of the frame. */
static void s4a(void)
{
	static const int off[] = { -16, -8, -4, 50, 200 };
	u32 i;
	open_bql(0); log_maps = true;
	for (i = 0; i < ARRAY_SIZE(off); i++) {
		struct sk_buff *skb = fragment_new(IPPROTO_UDP, 8, 0);
		char name[32];
		snprintf(name, sizeof(name), "UDP header at %d", off[i]);
		CHECK(!pskb_expand_head(skb, 64, 0, GFP_KERNEL), "setup: no memory");
		skb_set_transport_header(skb, off[i]);
		short_frame(name, skb, false, 60, 0);
	}
}
/* The length of a nonlinear frame counts: no byte too much, no byte too few. */
static void s4b(void)
{
	struct sk_buff *skb;
	int i;
	open_bql(0); log_maps = true;
	short_frame("nonlinear PTP, 47", ip_new(0, UDP | PTP, 0, 1, 39, 0), false, 81, 0);
	short_frame("nonlinear PTP, 60", ip_new(0, UDP | PTP, 0, 1, 52, 0), false, 94, 0);
	short_frame("nonlinear PTP, 18", ip_new(0, UDP | PTP, 0, 1, 10, 0), false, 81, 0);
	short_frame("nonlinear UDP, 30", ip_new(0, UDP, 0, 1, 22, 0), false, 64, 0);
	short_frame("TX ring, PTP, 8", eth_linear(fragment_new(IPPROTO_UDP, 8, PTP)), false, 81, 0);
	short_frame("TX ring, PTP, 47", eth_linear(fragment_new(IPPROTO_UDP, 47, PTP)), false, 81, 0);
	short_frame("TX ring, PTP, 30, clone", eth_linear(fragment_new(IPPROTO_UDP, 30, PTP)), true, 81, 0);
	short_frame("TX ring, UDP, 30", eth_linear(fragment_new(IPPROTO_UDP, 30, 0)), false, 64, 0);
	/* The IP header is linear, the UDP header is not. */
	skb = eth_linear(fragment_new(IPPROTO_UDP, 30, PTP));
	CHECK(__pskb_pull_tail(skb, 20), "setup: no memory");
	memset(skb_tail_pointer(skb), 0x5a, 8);
	short_frame("IP header linear, PTP, 30", skb, false, 81, 0);
	/* Half a UDP header after the IPv6 header, and none */
	for (i = 4; i >= 0; i -= 4) {
		skb = ip_new(0, UDP | V6, 10, 0, 0, 64); __skb_trim(skb, 54 + i);
		short_frame(i ? "UDPv6, 4" : "UDPv6, 0", skb, false, 62, 0);
	}
	if (!failed()) tx_traffic("after");
}

/* No memory for the padding or for the checksum: like E1 and E5. */
static void s5(void)
{
	static const struct { const char *name; int what; } t[] = { { "checksum", SUM }, { "padding after the checksum", PAD_SUM }, { "padding of ICMP", PAD_ICMP } };
	u32 i;
	open_bql(0);
	for (i = bp ? 2 : 0; i < ARRAY_SIZE(t); i++) { /* the RTL8125BP has no software checksum */
		lose_cleanly(t[i].name, t[i].what);
		if (failed()) return;
		lose_in_batch(t[i].name, t[i].what);
		complete_tx_done(0, ALL);
		CHECK(!left(0), "%u skbs left", left(0));
	}
	if (!failed()) tx_traffic("after");
}

/* ---- DMA addresses ---- */
/* The driver reads the buffer the NIC wrote, also a second time and with a timestamp in the next descriptor, and gives back
 * every mapping. B1b: DMA address = physical address - 16 MB. B1c: bounce buffers. */
static void b1(void)
{
	struct rtl8125_rx_ring *ring = &ftp->rx_ring[0];
	u32 i, k, bounced = 0;
	log_maps = strict = true;
	for (i = 0; i < NUM_RX_DESC; i++) bounced += is_swiotlb_buffer(&pdev->dev, dma_to_phys(&pdev->dev, GetRxBufferDmaPhyAddr(ring, i)));
	CHECK(bounced == (pdev->dev.bus_dma_limit ? NUM_RX_DESC : 0), "setup: %u bounce buffers", bounced);
	traffic("open");
	for (k = 0; k < 2; k++) {
		*(k ? &ptp_frames : &late_tails) = true;
		for (i = 0; i < 600 && !failed(); i++) {
			u32 ok = rx_ok[0] + 1;
			CHECK(nic_rx(0), "RX queue 0 is stuck");
			nic_irq(0);
			CHECK(WAIT(READ_ONCE(rx_ok[0]) == ok && !atomic_read(&polls), 200), "a frame with a %s is lost", k ? "timestamp" : "late tail");
			/* The driver does not count the descriptor of the timestamp in cur_rx, which stalls the queue. That is
			 * another defect, as old as the driver. Once it is fixed, check here that the two are equal. */
			if (k) ring->cur_rx = nic.rx_pos[0];
		}
		late_tails = ptp_frames = false;
	}
	CHECK(failed() || atomic64_read(&ftp->rx_tail_late) == 600, "setup: %lld late tails", atomic64_read(&ftp->rx_tail_late));
	shut(); rx_books("close"); reopen(); revive("reopen");
	suspend(); CHECK(!resume(), "resume fails"); revive("resume");
}

/* The descriptors are at DMA address 0. */
static dma_addr_t b2_dma;
static void b2_back(void) { ftp->DescArrayPhyAddr = b2_dma; }
static void b2(void)
{
	b2_dma = ftp->DescArrayPhyAddr; ftp->DescArrayPhyAddr = 0; step[P_CARRIER_OFF] = b2_back;
	shut();
	CHECK(!step[P_CARRIER_OFF] && !atomic_read(&rx_pages) && !irqs_held, "close does nothing: %d RX buffers, vectors %08lx", atomic_read(&rx_pages), irqs_held);
	if (step[P_CARRIER_OFF]) { step[P_CARRIER_OFF] = NULL; b2_back(); rtnl_lock(); rtl8125_close(fdev); rtnl_unlock(); }
	reopen(); revive("after");
}

/* When the reset times out the NIC still writes, until it is no bus master any more. */
static void b3(void)
{
	shut();
	CHECK(!early_frees, "close frees %u RX buffers while the NIC is bus master", early_frees);
	reopen(); revive("after");
}

/* ---- Open and probe that fail ---- */
static int try_open(void) { int rc; rtnl_lock(); rc = dev_open(fdev, NULL); rtnl_unlock(); return rc; }
/* Nothing is left of the open that has failed, and the next one works. */
static void open_failed(const char *name, u32 n, int rc, int want)
{
	u32 i, on = 0;
	for (i = 0; i < ftp->irq_nvecs; i++) on += !napi_off[i];
	CHECK(rc == want && !atomic_read(&rx_pages) && !on && !irqs_held && !master, "%s %u: open returns %d, %d RX buffers, %u NAPIs, vectors %08lx left",
	      name, n, rc, atomic_read(&rx_pages), on, irqs_held);
	rx_books(name);
	if (on) { rtnl_lock(); rtl8125_close(fdev); rtnl_unlock(); }
	if (failed()) return;
	reopen(); revive(name);
}
/* A vector is refused: after a good open, when the driver knows the vectors of that one, and at the first. */
static void o1(void)
{
	const u32 n = ftp->irq_nvecs, at[] = { 0, n / 2, n - 1 };
	u32 i;
	int rc;
	timer_on = one;
	for (i = 0; i < 6 && !failed(); i++) {
		shut();
		if (i & 1) memset(ftp->irq, 0, sizeof(ftp->irq));
		fail_irq = at[i / 2]; rc = try_open(); fail_irq = ALL;
		open_failed(i & 1 ? "first open, vector" : "vector", at[i / 2], rc, -EBUSY);
	}
}
/* No memory or no mapping for a buffer of the first ring, or of a later one: the driver has to free the rings before it. */
static void no_buffer(u32 n)
{
	u32 i;
	int rc;
	for (i = 0; i < 2 && !failed(); i++) {
		shut();
		*(i ? &fail_rx_map : &fail_page) = n; rc = try_open(); fail_rx_map = fail_page = 0;
		open_failed(i ? "mapping" : "page", n, rc, -ENOMEM);
	}
}
static void o2a(void) { no_buffer(1); no_buffer(RX_PER_RING / 2 + 1); }
static void o2b(void) { no_buffer(RX_PER_RING + 1); no_buffer(3 * RX_PER_RING + RX_PER_RING / 2 + 1); }

/* A chip the driver does not know, and no memory for the statistics: the probe fails and gives back everything once. */
static void o3(void)
{
	const struct pci_device_id id = {};
	struct net_device *dev = (void *)1;
	void __iomem *io = (void __iomem *)1;
	u32 i, old;
	shut();
	old = *reg32(TxConfig);
	device_initialize(&pci->dev);
	pci->resource[2] = (struct resource){ .start = SZ_1M, .end = SZ_1M + SZ_64K - 1, .flags = IORESOURCE_MEM };
	bar = ftp->mmio_addr;
	for (i = 0; i < 2; i++) {
		int rc;
		memset(&board, 0, sizeof(board)); netdevs_freed = 0;
		*reg32(TxConfig) = i ? 0x64100000 : 0x7c800000;
		/* Before the fix the whole probe of an unknown chip went on with a NULL device. */
		rc = i ? rtl8125_probe(pci, &id) : rtl8125_init_board(pci, &dev, &io);
		CHECK(rc == (i ? -ENOMEM : -ENODEV), "%s: the probe returns %d", i ? "no memory" : "unknown chip", rc);
		CHECK(!board.enabled && !board.regions && !board.bars && netdevs_freed == 1, "%s: enabled %d, regions %d, mappings %d, %u net_devices freed",
		      i ? "no memory" : "unknown chip", board.enabled, board.regions, board.bars, netdevs_freed);
	}
	*reg32(TxConfig) = old;
	pci_set_drvdata(pci, fdev);
	if (!failed()) { reopen(); revive("after"); }
}

/* ---- A shared interrupt line, and a NIC that sleeps ---- */
/* Another device on the line interrupts. */
static void foreign(u32 n, const char *when)
{
	u32 i, claimed = 0, writes = reg_writes;
	unsigned long fl;
	for (i = 0; i < n; i++) { local_irq_save(fl); claimed += irq_fn[0](1, irq_arg[0]) != IRQ_NONE; local_irq_restore(fl); }
	CHECK(!claimed && reg_writes == writes, "%s: %u of %u foreign interrupts claimed, %u register writes", when, claimed, n, reg_writes - writes);
}
/* An idle NIC, and one that is off the bus */
static void n1a(void)
{
	timer_on = true; link_up(); wait_idle();
	foreign(24, "idle");
	settle(); wait_idle();
	WRITE_ONCE(dead, true); foreign(24, "dead"); WRITE_ONCE(dead, false);
	if (failed()) { settle(); wait_idle(); }
	traffic("after");
}
/* Asleep: a link change is latched, but the NIC is masked and must stay so. */
static void n1_latch(void) { *reg32(ISR0_8125) = LinkChg; foreign(1, "going to sleep"); }
static void n1b(void)
{
	timer_on = true; link_up(); wait_idle();
	step[P_SLEEP] = n1_latch;
	suspend(); msleep(30);
	CHECK(!touched, "register access after a foreign interrupt while asleep");
	touched = false; foreign(24, "asleep"); msleep(30);
	CHECK(!touched && !*reg32(IMR0_8125), "asleep: registers touched %u, IMR0 %08x", touched, *reg32(IMR0_8125));
	CHECK(!resume(), "resume fails"); revive("resume");
	/* The same with the interface down */
	shut(); suspend();
	CHECK(!irqs_held, "setup: the vector is still requested");
	CHECK(!resume(), "resume fails"); reopen(); revive("reopen");
}
static void nic_shutdown(void)
{
	const u32 flags = ftp->flags; /* the interrupt mode, which shutdown gives up */
	rtl8125_shutdown(pci);
	ftp->flags = flags;
}
static void shutdown_over(void) { rtnl_lock(); netif_device_attach(fdev); dev_close(fdev); rtnl_unlock(); }
/* While suspend or shutdown runs, frames still arrive. The line stays asserted until the driver masks or acknowledges: refusing
 * it is a storm. */
static u32 n1_own, n1_none;
static void n1_frame(void)
{
	unsigned long fl;
	u32 n = 0;
	spin_lock_irqsave(&nic.lock, fl); *reg32(ISR0_8125) |= RxOK; spin_unlock_irqrestore(&nic.lock, fl);
	while (*reg32(ISR0_8125) & *reg32(IMR0_8125) && n++ < 1000) {
		local_irq_save(fl); n1_own++; n1_none += irq_fn[0](1, irq_arg[0]) == IRQ_NONE; local_irq_restore(fl);
	}
}
static void n1c(void)
{
	static const struct { enum point at; void (*stop)(void); } t[] = {
		{ P_CARRIER_OFF, suspend }, { P_NAPI_OFF, suspend }, { P_DETACH, suspend }, { P_CARRIER_OFF, nic_shutdown } };
	u32 i;
	timer_on = true;
	for (i = 0; i < ARRAY_SIZE(t); i++) {
		link_up(); traffic("before");
		n1_own = n1_none = 0;
		step[t[i].at] = n1_frame;
		t[i].stop();
		CHECK(!step[t[i].at] && (n1_own || t[i].at != P_CARRIER_OFF), "setup: no interrupt meanwhile");
		CHECK(!n1_none, "%s: %u of %u interrupts of the NIC itself refused", t[i].stop == suspend ? "suspend" : "shutdown", n1_none, n1_own);
		CHECK(n1_own < 1000, "the handler claims an interrupt and leaves it asserted");
		msleep(30);
		CHECK(!touched && !*reg32(IMR0_8125), "asleep: registers touched %u, IMR0 %08x", touched, *reg32(IMR0_8125));
		if (t[i].stop == suspend) CHECK(!resume(), "resume fails"); else { shutdown_over(); reopen(); }
		revive("after");
	}
}

/* The NIC is stopped, and another device interrupts just before the detach. The handler finds a late timer event, which
 * makes it unmask the NIC, and a link change comes. After the detach nobody would take that interrupt. */
static bool n1_in;
static void n1_link(void) { *reg32(ISR0_8125) |= LinkChg; }
static void n1_hold(void) { smp_store_release(&n1_in, true); WAIT(!netif_device_present(fdev), 200); udelay(200); }
static void n1_enter(u32 event)
{
	unsigned long fl;
	spin_lock_irqsave(&nic.lock, fl); *reg32(ISR0_8125) |= event; spin_unlock_irqrestore(&nic.lock, fl);
	irq_raise(1);
	CHECK(WAIT(smp_load_acquire(&n1_in), 500), "setup: no handler");
}
static void n1_timer(void) { ftp->keep_intr_cnt = 0; step[P_HANDLER] = n1_hold; step[P_IRQ_OFF] = n1_link; n1_enter(PCSTimeout); }
static void n1d(void)
{
	timer_on = true; link_up(); traffic("before");
	step[P_PTP_CTRL] = n1_timer; /* between the stop and the detach */
	suspend();
	CHECK(!step[P_PTP_CTRL] && !step[P_HANDLER] && !step[P_IRQ_OFF], "setup: no interrupt");
	CHECK(!*reg32(IMR0_8125), "asleep with IMR0 %08x", *reg32(IMR0_8125));
	CHECK(!refused, "an interrupt after the detach is refused");
	msleep(30);
	CHECK(!touched, "register access while asleep");
	CHECK(!resume(), "resume fails"); revive("resume");
}
/* The same while open still has the NIC marked as down, or just after open has waited for the handler: it must not leave the
 * link interrupt masked that open arms next. */
static void n1_armed(void) { smp_store_release(&n1_in, true); WAIT(*reg32(IMR0_8125) & LinkChg, 100); }
static void n1_open(void) { step[P_IRQ_OFF] = n1_armed; n1_enter(LinkChg); }
static void n1e(void)
{
	static const enum point p[] = { P_PTP_CTRL, P_SYNCED };
	u32 i;
	timer_on = true; link_up();
	for (i = 0; i < ARRAY_SIZE(p); i++) {
		shut();
		n1_in = false; step[p[i]] = n1_open;
		reopen();
		CHECK(n1_in || i, "setup: no interrupt");
		step[p[i]] = NULL; h_synchronize_irq(0);
		CHECK(WAIT(*reg32(IMR0_8125) & LinkChg, 200), "open leaves the link interrupt masked: IMR0 %08x", *reg32(IMR0_8125));
		revive("after");
	}
}

/* netconsole with no_console_suspend sends, and polls the NIC, only while the device is present. So detach before NAPI
 * stops. But the handler of a shared interrupt refuses all interrupts from the detach on, so there the NIC must be
 * quiet first. */
static void n4_stopping(void) { CHECK(!netif_device_present(fdev), "netpoll may poll a NIC that suspend is stopping"); }
static void n4_detach(void)
{
	CHECK(napi_off[0] && !*reg32(IMR0_8125) && !nic.cmd, "detached with NAPI %s, IMR0 %08x, ChipCmd %02x", napi_off[0] ? "off" : "on", *reg32(IMR0_8125), nic.cmd);
}
static void n4_queues(void) { CHECK(!stopped(0), "the queues are stopped before NAPI, which makes netpoll poll"); }
static void n4(void)
{
	const bool shared = !(ftp->flags & (RTL_MSI | RTL_MSIX));
	timer_on = one; link_up(); traffic("before");
	step[P_NAPI_OFF] = shared ? n4_queues : n4_stopping;
	if (shared) step[P_DETACH] = n4_detach;
	suspend();
	CHECK(!step[P_NAPI_OFF] && !step[P_DETACH] && !netif_device_present(fdev), "setup: no suspend");
	CHECK(!resume() && netif_device_present(fdev), "resume fails");
	revive("resume");
}

/* Suspend turns timestamping off with NAPI stopped, because the messages of that can end in netpoll too, and before the
 * rings are rebuilt, because that takes the frame that waits for its timestamp. */
static void n5_off(void)
{
	u32 i, on = 0;
	for (i = 0; i < ftp->irq_nvecs; i++) on += !napi_off[i];
	CHECK(!on && left(0) == 1, "timestamping goes off with %u NAPIs on and %u frames in the ring", on, left(0));
}
static void n5(void)
{
	timer_on = one; link_up(); traffic("before");
	stamp_set(STAMP_ON);
	CHECK(stamp_send(), "setup: no request");
	step[P_PTP_CTRL] = n5_off;
	suspend();
	CHECK(!step[P_PTP_CTRL] && !*(u16 *)reg32(PTP_CTRL_8125), "suspend leaves timestamping on");
	CHECK(!left(0), "asleep with %u skbs", left(0));
	CHECK(!resume(), "resume fails"); revive("resume");
}

/* Reading the statistics asks the NIC for its counters, but not while it sleeps or after shutdown. */
static struct rtl8125_counters *n3_tally;
static bool n3_setup(void)
{
	timer_on = one;
	if (one) link_up();
	n3_tally = dma_alloc_coherent(&pdev->dev, sizeof(*n3_tally), &ftp->tally_paddr, GFP_KERNEL);
	fdev->tstats = netdev_alloc_pcpu_stats(struct pcpu_sw_netstats);
	if (!CHECK(n3_tally && fdev->tstats, "setup: no memory")) return false;
	n3_tally->tx_errors = cpu_to_le64(7);
	WRITE_ONCE(ftp->tally_vaddr, n3_tally);
	return true;
}
static void n3_done(void)
{
	WRITE_ONCE(ftp->tally_vaddr, NULL); msleep(20); synchronize_net();
	free_percpu(fdev->tstats); fdev->tstats = NULL;
	dma_free_coherent(&pdev->dev, sizeof(*n3_tally), n3_tally, ftp->tally_paddr);
}
static void n3_read(const char *when, bool awake)
{
	struct rtnl_link_stats64 st;
	u32 n = reg_reads + reg_writes;
	dev_get_stats(fdev, &st);
	n = reg_reads + reg_writes - n;
	CHECK(awake ? n : !n, "%s: %u register accesses", when, n);
	CHECK(st.tx_errors == 7, "%s: tx_errors is %llu", when, st.tx_errors);
}
static void n3a(void)
{
	if (!n3_setup()) return;
	wait_idle();
	n3_read("up", true);
	suspend(); n3_read("up, suspended", false); CHECK(!resume(), "resume fails"); revive("resume");
	wait_idle(); n3_read("resumed", true);
	shut(); n3_read("down", true);
	suspend(); n3_read("down, suspended", false); CHECK(!resume() && netif_device_present(fdev), "resume fails");
	nic_shutdown(); n3_read("down, shut down", false); shutdown_over();
	reopen(); revive("reopen"); wait_idle();
	nic_shutdown(); n3_read("up, shut down", false); shutdown_over();
	reopen(); revive("after");
	n3_done();
}
/* A reader is in the middle of it when the NIC goes to sleep. */
static DECLARE_COMPLETION(n3_in);
static DECLARE_COMPLETION(n3_out);
static bool n3_go;
static void n3_stall(void)
{
	u32 i;
	complete(&n3_in);
	for (i = 0; i < 1500 && !READ_ONCE(n3_go); i++) mdelay(1);
}
static int n3_reader(void *unused) { struct rtnl_link_stats64 st; dev_get_stats(fdev, &st); kthread_complete_and_exit(&n3_out, 0); }
static void n3_race(const char *when, void (*sleep)(void))
{
	u32 n;
	reinit_completion(&n3_in); reinit_completion(&n3_out); n3_go = false;
	step[P_DUMP] = n3_stall;
	if (!CHECK(!IS_ERR(kthread_run_on_cpu(n3_reader, NULL, NIC_CPU, "reader%u")), "setup: no thread")) return;
	if (!CHECK(wait_for_completion_timeout(&n3_in, HZ), "%s: the statistics do not ask the NIC", when)) step[P_DUMP] = NULL;
	sleep();
	n = reg_reads + reg_writes;
	WRITE_ONCE(n3_go, true);
	wait_for_completion(&n3_out);
	n = reg_reads + reg_writes - n;
	CHECK(!n, "%s: a reader goes on with %u register accesses", when, n);
}
static void n3b(void)
{
	if (!n3_setup()) return;
	n3_race("suspend", suspend); CHECK(!resume(), "resume fails"); revive("resume");
	shut();
	n3_race("suspend while down", suspend); CHECK(!resume(), "resume fails");
	n3_race("shutdown while down", nic_shutdown); shutdown_over();
	reopen(); revive("reopen");
	n3_race("shutdown", nic_shutdown); shutdown_over();
	reopen(); revive("after");
	n3_done();
}

/* The interrupt handlers of MSI and MSI-X write the same registers as before, for a received frame and a sent one. */
static void n2(void)
{
	timer_on = one; link_up(); wait_idle();
	trace_start();
	nic_rx(0); nic_irq(0);
	CHECK(WAIT(READ_ONCE(rx_ok[0]) == 1 && idle(), 1000), "setup: no frame");
	trace_end("receive", one ? 59 : 3, one ? 0xb63966a9 : 0x884aca9d);
	trace_start();
	send(0, false, false); complete_tx_done(0, ALL); wait_idle();
	trace_end("send", one ? 60 : 4, one ? 0x39459cd2 : 0x20695197);
}

/* ---- Wake-on-LAN ---- */
/* The magic packet works on every chip. RSS, PTP, the RX descriptors (see setup) and the queues stay those of the chip. */
#define MAGIC (nic.mac[0xC0B6 / 2] & 1)
static void m2_set(u32 opts)
{
	struct ethtool_wolinfo wol = { .wolopts = opts };
	rtnl_lock(); CHECK(!rtl8125_ethtool_ops.set_wol(fdev, &wol), "ethtool -s wol fails"); rtnl_unlock();
}
static void m2(void)
{
	const bool ab = ftp->mcfg <= CFG_METHOD_5;
	struct hwtstamp_config c = {};
	struct ethtool_wolinfo wol = {};
	u32 i;
	CHECK(!!(ftp->flags & EnablePtp) == ab && !!(ftp->flags & EnableRss) == !one, "flags %08x", ftp->flags);
	CHECK(!!ftp->ptp_clock == ab && (stamp_ioctl(SIOCGHWTSTAMP, &c) == (ab ? 0 : -EOPNOTSUPP)), "the PTP clock is wrong");
	CHECK(ftp->wol_opts & WAKE_MAGIC, "the driver does not see that the firmware left the magic packet on");
	CHECK(!MAGIC, "the magic packet is on while the interface is up");
	for (i = 0; i < 2; i++) {
		m2_set(i ? WAKE_MAGIC : 0);
		rtl8125_ethtool_ops.get_wol(fdev, &wol);
		CHECK(wol.wolopts == (i ? WAKE_MAGIC : 0), "ethtool shows wol %x", wol.wolopts);
		shut(); CHECK(MAGIC == i, "closed with wol %s: the magic packet is %s", i ? "g" : "d", MAGIC ? "on" : "off");
		reopen(); CHECK(!MAGIC, "reopen leaves the magic packet on");
		suspend(); CHECK(MAGIC == i, "suspended with wol %s: the magic packet is %s", i ? "g" : "d", MAGIC ? "on" : "off");
		CHECK(!resume(), "resume fails");
	}
}

/* A closed NIC follows every change of wol from one suspend to the next. The other bits of the register stay. */
static void m3(void)
{
	static const u32 opts[] = { WAKE_MAGIC, WAKE_MAGIC | WAKE_PHY, WAKE_PHY, WAKE_MAGIC, 0 };
	u16 *reg = &nic.mac[0xC0B6 / 2], want;
	u32 i;
	CHECK(ftp->wol_opts & WAKE_MAGIC, "the driver does not see that the firmware left the magic packet on");
	shut();
	*reg = 0xa5a4; /* as after the probe */
	for (i = 0; i < ARRAY_SIZE(opts); i++) {
		if (i) m2_set(opts[i]); /* the first time it is what the probe found */
		suspend();
		want = 0xa5a4 | !!(opts[i] & WAKE_MAGIC);
		CHECK(*reg == want, "suspend %u while closed, wol %x: 0xC0B6 is %04x, want %04x", i, ftp->wol_opts, *reg, want);
		CHECK(!resume(), "resume fails");
	}
	reopen(); CHECK(!MAGIC, "open leaves the magic packet on");
}

/* By default a RTL8125B with 32 vectors and MSI-X, on a system where the DMA address is the physical one. */
enum { INTX = 1, OFFSET = 2, BOUNCE = 4 };
static const struct test_case { const char *name; void (*run)(void); u32 mcfg, nvecs, how; } cases[] = {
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
	/* x: with INTx, which has code of its own */
	{ "L13x", l13, CFG_METHOD_3, 1, INTX }, { "I1x", i1, CFG_METHOD_5, 1, INTX }, { "I2x", i2, CFG_METHOD_3, 1, INTX },
	{ "I3x", i3, CFG_METHOD_8, 1, INTX }, { "I4x", i4, CFG_METHOD_3, 1, INTX }, { "I6x", i6, CFG_METHOD_5, 1, INTX },
	{ "F1", f1 }, { "F2", f2 }, { "F3", f3 }, { "F4", f4 }, { "F5", f5 },
	{ "S1", s1 }, { "S2", s2 }, { "S3", s3 }, { "S3b", s3, CFG_METHOD_8 }, { "S3c", s3, CFG_METHOD_10, 1 }, { "S4a", s4a }, { "S4b", s4b }, { "S5", s5 }, { "S5b", s5, CFG_METHOD_8 },
	{ "B1", b1 }, { "B1b", b1, 0, 0, OFFSET }, { "B1c", b1, 0, 0, BOUNCE }, { "B2", b2 }, { "B3", b3 },
	{ "O1", o1 }, { "O1b", o1, CFG_METHOD_5, 1 }, { "O2a", o2a }, { "O2b", o2b }, { "O3", o3 },
	{ "N1a", n1a, CFG_METHOD_5, 1, INTX }, { "N1b", n1b, CFG_METHOD_5, 1, INTX }, { "N1c", n1c, CFG_METHOD_5, 1, INTX },
	{ "N1c1", n1c, CFG_METHOD_5, 1 }, { "N1d", n1d, CFG_METHOD_5, 1, INTX }, { "N1e", n1e, CFG_METHOD_5, 1, INTX },
	{ "N2", n2 }, { "N2b", n2, CFG_METHOD_5, 22 }, { "N2c", n2, CFG_METHOD_5, 1 },
	{ "N3a", n3a }, { "N3ax", n3a, CFG_METHOD_5, 1, INTX }, { "N3b", n3b }, { "N3bx", n3b, CFG_METHOD_5, 1, INTX },
	{ "N4", n4 }, { "N4b", n4, CFG_METHOD_5, 1 }, { "N4x", n4, CFG_METHOD_5, 1, INTX },
	{ "N5", n5 }, { "N5b", n5, CFG_METHOD_5, 1 }, { "N5x", n5, CFG_METHOD_5, 1, INTX },
	{ "M2", m2 }, { "M2b", m2, CFG_METHOD_2, 1 }, { "M2c", m2, CFG_METHOD_8 }, { "M2d", m2, CFG_METHOD_8, 1 }, { "M2e", m2, CFG_METHOD_10, 1 },
	{ "M3", m3 }, { "M3b", m3, CFG_METHOD_2, 1 }, { "M3c", m3, CFG_METHOD_10, 1 },
};

/* What rtl8125_init_board() and rtl8125_probe() do, without PCI. */
static int setup(const struct test_case *c)
{
	const u32 mcfg = c->mcfg ?: CFG_METHOD_5, nvecs = c->nvecs ?: 32;
	u32 i, q;
	int rc;
	one = nvecs == 1; bp = mcfg >= CFG_METHOD_8;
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
	if (c->how == OFFSET) { /* the RAM starts at 1 GB. The device frees the map. */
		struct bus_dma_region *m = kcalloc(2, sizeof(*m), GFP_KERNEL);
		if (!m) return -ENOMEM;
		m->cpu_start = SZ_1G; m->size = 1ull << 40; m->offset = SZ_16M; m->dma_start = m->cpu_start - m->offset;
		pdev->dev.dma_range_map = m;
	}
	if (c->how == BOUNCE) pdev->dev.bus_dma_limit = pdev->dev.dma_io_tlb_mem->end - 1;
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
	if (c->how != INTX) rtl8125_set_flag(ftp, one ? RTL_MSI : RTL_MSIX); /* as rtl8125_msi_allocate_interrupts() */
	if (c->run == m2 || c->run == m3) { nic.mac[0xC0B6 / 2] = 1; *(u8 *)reg32(Config1) = PMEnable; } /* the firmware left it on */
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
		CHECK(!irqs_held, "close: the vectors %08lx are still requested", irqs_held);
		if (strict) rx_books("last close");
		CHECK(stamp_clean(), "close: a timestamp is still pending");
		CHECK(!refused, "%u interrupts of the NIC itself refused", refused);
		unregister_netdev(fdev);
		rtl8125_cancel_all_schedule_work(ftp);
		for (q = 0; q < 32; q++) h_synchronize_irq(q);
	}
	hrtimer_cancel(&nic_timer);
	CHECK(!log_maps || !mapped(), "close: %u TX buffers stay mapped", mapped());
	rx_sweep();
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
