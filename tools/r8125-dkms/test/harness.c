// Runs the real rtl8125_rx_interrupt() against a fake NIC. Only for a throwaway
// arm64 VM with at least 4 CPUs: see run.sh and ../observer/test.sh.
// The fake NIC writes frames through a non-cacheable mapping, like
// non-coherent DMA, and can publish the descriptor before the frame's tail
// (late_ppm, late_ns, gran) or never write the tail (lost_ppm).
// It does not model PCIe or the RK3588 interconnect.
#include <linux/module.h>
#undef module_init
#undef module_exit
#define module_init(x)
#define module_exit(x)
#include "r8125_real.c"
#include <linux/platform_device.h>
#include <linux/kthread.h>
#include <linux/crc32.h>
#include <linux/debugfs.h>
#include <linux/vmalloc.h>
#undef module_init
#undef module_exit
#define module_init(fn) int init_module(void) __attribute__((alias(#fn)));
#define module_exit(fn) void cleanup_module(void) __attribute__((alias(#fn)));

#define MAXQ 2

static uint frames = 1000000; module_param(frames, uint, 0444);      /* per queue */
static uint queues = 1; module_param(queues, uint, 0444);
static uint late_ppm; module_param(late_ppm, uint, 0444);
static uint late_ns = 1000; module_param(late_ns, uint, 0444);
static bool late_rand; module_param(late_rand, bool, 0444);          /* 0..late_ns */
static uint gran = 32; module_param(gran, uint, 0444);
static uint lost_ppm; module_param(lost_ppm, uint, 0444);
static uint vlan_ppm; module_param(vlan_ppm, uint, 0444);
static uint runt_ppm; module_param(runt_ppm, uint, 0444);
static uint nofcs; module_param(nofcs, uint, 0444);                  /* NIC that stores no valid FCS */
static uint flen; module_param(flen, uint, 0444);                    /* 0 = random 60..1514 */
static uint gap_ns; module_param(gap_ns, uint, 0444);
static uint rxall; module_param(rxall, uint, 0444);
static char *label = ""; module_param(label, charp, 0444);
static bool gate; module_param(gate, bool, 0444);                    /* return from insmod, start on go=1 */
static bool go; module_param(go, bool, 0644);
static bool done; module_param(done, bool, 0444);

/* seen[seq]: what was sent and what the stack got. The truth for each frame. */
enum { NORMAL = 1, KLATE, KLOST, KVLAN, KRUNT, WHOLE_OLD = 0x20, CORRUPT = 0x40, DELIVERED = 0x80 };

struct queue {
        uint idx;
        u32 next;       /* frame that the driver delivers next */
        void *nc[NUM_RX_DESC];
        struct RxDescV3 *descs;
        dma_addr_t descs_dma;
        u8 *tmpl;
        u64 n_ok, n_corrupt, n_len, n_csum, n_late, n_lost, n_vlan, n_runt, n_corrupt_vlan, n_dup;
        u64 poll_ns, poll_pkts, poll_max_ns;
};
static struct queue qs[MAXQ];
static struct platform_device *pdev;
static struct net_device *fdev;
static struct rtl8125_private *ftp;
static u8 *seen;
static u64 *t_own, *t_tail; /* when the descriptor and the late tail were visible */
static bool stop_poll, stopping;
static struct dentry *dbg;
static struct debugfs_blob_wrapper b_seen, b_own, b_tail;
static DECLARE_COMPLETION(finished);

static inline u8 pat(u32 seq, u32 i) { return (u8)((seq * 2654435761u >> 8) + i * 31 + (i >> 5) * (seq | 1)); }

static u32 frame_len_of(u32 seq)
{
        return flen ? flen : 64 - 4 + (seq * 2654435761u >> 7) % (1514 - 60 + 1);
}

static const int poll_cpu[MAXQ] = { 2, 1 }, nic_cpu[MAXQ] = { 3, 0 };

static rx_handler_result_t handler(struct sk_buff **pskb)
{
        struct sk_buff *skb = *pskb;
        struct queue *q = &qs[smp_processor_id() == poll_cpu[0] ? 0 : 1];
        const u8 *d = skb_mac_header(skb);
        u32 seq, len = skb->len + ETH_HLEN, i;
        bool bad = false;

        /* The ring keeps the order, so the next frame is known without trusting the
         * bytes. The driver may drop frames: then a later number is in the frame. */
        while (q->next < (q->idx + 1) * frames && (seen[q->next] & 7) == KRUNT) q->next++;
        seq = get_unaligned_be32(d + 14);
        if (skb->protocol != htons(0x88B5) || seq < q->next || seq >= (q->idx + 1) * frames) {
                if (q->next >= (q->idx + 1) * frames) { q->n_len++; goto out; }
                seq = q->next;
                q->next = seq + 1;
                q->n_dup++; seen[seq] |= CORRUPT | WHOLE_OLD | DELIVERED;
                goto out;
        }
        q->next = seq + 1;
        if (len != frame_len_of(seq)) { q->n_len++; seen[seq] |= CORRUPT; goto out; }
        if (skb->ip_summed != CHECKSUM_NONE) q->n_csum++;
        for (i = 18; i < len; i++) if (d[i] != pat(seq, i)) { bad = true; break; }
        if (bad) {
                if ((seen[seq] & 7) == KVLAN) q->n_corrupt_vlan++; else q->n_corrupt++;
                seen[seq] |= CORRUPT;
        } else {
                q->n_ok++;
        }
        seen[seq] |= DELIVERED;
out:
        consume_skb(skb);
        return RX_HANDLER_CONSUMED;
}

static int fpoll(struct napi_struct *napi, int budget)
{
        struct queue *q = &qs[napi - ftp->napi];
        u64 t = ktime_get_ns(), d;
        int n = rtl8125_rx_interrupt(ftp, q->idx, budget);

        d = ktime_get_ns() - t;
        if (n) { q->poll_ns += d; q->poll_pkts += n; if (d > q->poll_max_ns) q->poll_max_ns = d; }
        if (READ_ONCE(stop_poll) && n < budget) { napi_complete_done(napi, n); return n; }
        return budget; /* keep polling: the freshest descriptor is taken at once */
}

static void kick(void *napi) { napi_schedule(napi); }

static int nic(void *arg)
{
        struct queue *q = arg;
        u32 n, slot = 0;

        for (n = 0; n < frames && !READ_ONCE(stopping); n++, slot = (slot + 1) % NUM_RX_DESC) {
                struct RxDescV3 *d = &q->descs[slot];
                u8 *b = q->nc[slot], *tmpl = q->tmpl;
                u32 seq = q->idx * frames + n, len = frame_len_of(seq), tot = len + 4, i, crc, tail = 0, st, opts2 = 0;
                /* The first frames are intact: the driver drops nothing before it has seen a valid FCS. */
                u32 r = n < 16 ? 1000000 : get_random_u32() % 1000000;
                unsigned long to = jiffies + 5 * HZ;
                u8 kind = NORMAL;

                while (!(le32_to_cpu(READ_ONCE(d->RxDescNormalDDWord4.opts1)) & DescOwn)) {
                        if (time_after(jiffies, to)) { pr_err("harness: ring stuck at %u\n", seq); return 0; }
                        cpu_relax();
                }
                dma_rmb();
                memcpy(tmpl, fdev->dev_addr, 6); memset(tmpl + 6, 2, 6);
                put_unaligned_be16(0x88B5, tmpl + 12); put_unaligned_be32(seq, tmpl + 14);
                for (i = 18; i < len; i++) tmpl[i] = pat(seq, i);
                crc = ~crc32_le(~0, tmpl, len);
                if (nofcs) crc ^= 0x5a5a5a5a;
                put_unaligned_le32(crc, tmpl + len);
                if (r < late_ppm) kind = KLATE;
                else if (r < late_ppm + lost_ppm) kind = KLOST;
                else if (r < late_ppm + lost_ppm + vlan_ppm) { kind = KVLAN; opts2 = RxVlanTag | 0x0a00; put_unaligned_le32(~crc, tmpl + len); }
                else if (r < late_ppm + lost_ppm + vlan_ppm + runt_ppm) { kind = KRUNT; tot = r % 18; }
                if (kind == KLATE || kind == KLOST) { tail = tot % gran; if (!tail) tail = gran; }
                /* The old bytes in the buffer can be the right ones: then nothing is lost. */
                if (kind == KLOST && !memcmp(b + tot - tail, tmpl + tot - tail, tail)) kind = NORMAL;
                seen[seq] = kind;
                memcpy(b, tmpl, tot - tail);
                d->RxDescNormalDDWord4.opts2 = cpu_to_le32(opts2);
                dma_wmb();
                st = tot | FirstFrag_V3 | LastFrag_V3 | (le32_to_cpu(d->RxDescNormalDDWord4.opts1) & RingEnd);
                WRITE_ONCE(d->RxDescNormalDDWord4.opts1, cpu_to_le32(st));
                if (t_own) t_own[seq] = ktime_get_raw_fast_ns();
                if (kind == KLATE) {
                        u32 ns = late_rand ? get_random_u32() % (late_ns + 1) : late_ns;

                        if (ns) ndelay(ns);
                        memcpy(b + tot - tail, tmpl + tot - tail, tail); wmb();
                        if (t_tail) t_tail[seq] = ktime_get_raw_fast_ns();
                        q->n_late++;
                }
                if (kind == KLOST) q->n_lost++;
                if (kind == KVLAN) q->n_vlan++;
                if (kind == KRUNT) q->n_runt++;
                if (gap_ns) ndelay(gap_ns);
                if (!(n & 1023)) cond_resched();
        }
        return 0;
}

static int carrier(struct net_device *d, bool on)
{
        if (on) netif_carrier_on(d); else netif_carrier_off(d);
        return 0;
}

static netdev_tx_t xmit(struct sk_buff *skb, struct net_device *d) { dev_kfree_skb_any(skb); return NETDEV_TX_OK; }
static const struct net_device_ops fops = { .ndo_start_xmit = xmit, .ndo_change_carrier = carrier };
static const struct ethtool_ops eops = {
        .get_strings = rtl8125_get_strings, .get_sset_count = rtl8125_get_sset_count,
        .get_ethtool_stats = rtl8125_get_ethtool_stats,
};

static int traffic(void *unused)
{
        struct task_struct *t[MAXQ];
        u32 i, missing[8] = {0};
        struct queue s = {};

        while (gate && !READ_ONCE(go) && !READ_ONCE(stopping)) msleep(20);
        for (i = 0; i < queues; i++) {
                napi_enable(&ftp->napi[i]);
                smp_call_function_single(poll_cpu[i], kick, &ftp->napi[i], 1);
                t[i] = kthread_create(nic, &qs[i], "fakenic%u", i);
                kthread_bind(t[i], nic_cpu[i]); get_task_struct(t[i]);
        }
        for (i = 0; i < queues; i++) wake_up_process(t[i]);
        for (i = 0; i < queues; i++) {
                while (!READ_ONCE(t[i]->exit_state)) msleep(20);
                put_task_struct(t[i]);
        }
        msleep(100); WRITE_ONCE(stop_poll, true); msleep(50);
        for (i = 0; i < queues; i++) {
                const struct queue *q = &qs[i];

                napi_disable(&ftp->napi[i]);
                s.n_ok += q->n_ok; s.n_corrupt += q->n_corrupt; s.n_len += q->n_len; s.n_csum += q->n_csum;
                s.n_late += q->n_late; s.n_lost += q->n_lost; s.n_vlan += q->n_vlan; s.n_runt += q->n_runt;
                s.n_corrupt_vlan += q->n_corrupt_vlan; s.n_dup += q->n_dup;
                s.poll_ns += q->poll_ns; s.poll_pkts += q->poll_pkts; s.poll_max_ns = max(s.poll_max_ns, q->poll_max_ns);
        }
        for (i = 0; i < frames * queues; i++) if (!(seen[i] & DELIVERED)) missing[seen[i] & 7]++;
        pr_info("harness[%s]: frames=%u ok=%llu CORRUPT=%llu badlen=%llu csum_trusted=%llu | injected late=%llu lost=%llu vlan=%llu runt=%llu | not delivered: normal=%u late=%u lost=%u vlan=%u runt=%u | corrupt_vlan=%llu whole_old=%llu | ns/pkt=%llu max_poll_us=%llu\n",
                label, frames * queues, s.n_ok, s.n_corrupt, s.n_len, s.n_csum, s.n_late, s.n_lost, s.n_vlan, s.n_runt,
                missing[NORMAL], missing[KLATE], missing[KLOST], missing[KVLAN], missing[KRUNT], s.n_corrupt_vlan, s.n_dup,
                s.poll_pkts ? s.poll_ns / s.poll_pkts : 0, s.poll_max_ns / 1000);
        WRITE_ONCE(done, true);
        complete(&finished);
        return 0;
}

/* Every receive mode must leave AcceptMulticast set: a macvlan on the NIC makes it promiscuous. */
static void check_rx_mode(void)
{
        static const u8 group[ETH_ALEN] = { 0x01, 0x00, 0x5e, 0x00, 0x00, 0x12 };
        static const struct { uint flag; const char *name; } modes[] = {
                { 0, "filter" }, { IFF_ALLMULTI, "allmulti" }, { IFF_PROMISC, "promisc" },
        };
        u32 i;

        rtnl_lock();
        ftp->mcfg = CFG_METHOD_5; /* RTL8125B; selects the RxConfig mask */
        dev_mc_add(fdev, group);
        for (i = 0; i < ARRAY_SIZE(modes); i++) {
                fdev->flags |= modes[i].flag;
                rtl8125_set_rx_mode(fdev);
                fdev->flags &= ~modes[i].flag;
                pr_info("harness[%s]: rx mode %s: multicast %s\n", label, modes[i].name,
                        RTL_R32(ftp, RxConfig) & AcceptMulticast ? "on" : "off");
        }
        dev_mc_del(fdev, group);
        ftp->mcfg = 0;
        rtnl_unlock();
}

static int h_probe(struct platform_device *p) { return 0; }
static struct platform_driver h_driver = { .probe = h_probe, .driver.name = "r8125h" };

static int __init h_init(void)
{
        struct task_struct *t;
        u32 i, k;
        int rc = -ENOMEM;

        /* A frame and its FCS must fit the 2048-byte template. */
        if (!is_power_of_2(gran) || !frames || !queues || queues > MAXQ || (flen && (flen < 60 || flen > 2044)))
                return -EINVAL;

        rc = platform_driver_register(&h_driver);
        if (rc) return rc;
        pdev = platform_device_register_simple("r8125h", -1, NULL, 0);
        if (IS_ERR(pdev)) { platform_driver_unregister(&h_driver); return PTR_ERR(pdev); }
        pdev->dev.dma_mask = &pdev->dev.coherent_dma_mask;
        dma_set_mask_and_coherent(&pdev->dev, DMA_BIT_MASK(64));
        fdev = alloc_etherdev(sizeof(*ftp));
        ftp = netdev_priv(fdev); ftp->dev = fdev; ftp->device = &pdev->dev;
        ftp->mmio_addr = (void __iomem *)kzalloc(PAGE_SIZE * 4, GFP_KERNEL);
        ftp->RxDescType = RX_DESC_RING_TYPE_3; ftp->flags = EnableRss | EnablePtp;
        ftp->num_rx_rings = queues; ftp->msg_enable = 0;
        SET_NETDEV_DEV(fdev, &pdev->dev);
        strscpy(fdev->name, "fake0", IFNAMSIZ); eth_hw_addr_random(fdev);
        fdev->netdev_ops = &fops; fdev->ethtool_ops = &eops;
        for (i = 0; i < queues; i++) netif_napi_add(fdev, &ftp->napi[i], fpoll);
        if (register_netdev(fdev)) return -EIO;
        if (rxall) fdev->features |= NETIF_F_RXALL;
        check_rx_mode();
        rtnl_lock(); rc = netdev_rx_handler_register(fdev, handler, NULL); fdev->flags |= IFF_UP; set_bit(__LINK_STATE_START, &fdev->state); rtnl_unlock();

        seen = vzalloc(frames * queues);
        if (gate) { t_own = vzalloc(8ul * frames * queues); t_tail = vzalloc(8ul * frames * queues); }
        for (k = 0; k < queues; k++) {
                struct queue *q = &qs[k];
                struct rtl8125_rx_ring *ring = &ftp->rx_ring[k];

                q->idx = k; q->next = k * frames;
                q->descs = dma_alloc_coherent(&pdev->dev, NUM_RX_DESC * sizeof(*q->descs), &q->descs_dma, GFP_KERNEL);
                ftp->rx_ring[k].RxDescArray = (struct RxDesc *)q->descs;
                q->tmpl = kzalloc(2048, GFP_KERNEL);
                for (i = 0; i < NUM_RX_DESC; i++) {
                        struct page *pg[1];

                        if (rtl8125_alloc_rx_buffer_page(ftp, k, i)) return -ENOMEM;
                        pg[0] = pfn_to_page(PHYS_PFN(GetRxBufferDmaPhyAddr(ring, i)));
                        q->nc[i] = vmap(pg, 1, VM_MAP, pgprot_writecombine(PAGE_KERNEL));
                }
        }
        dbg = debugfs_create_dir("harness", NULL);
        b_seen = (struct debugfs_blob_wrapper){ seen, frames * queues }; debugfs_create_blob("seen", 0400, dbg, &b_seen);
        if (gate) {
                b_own = (struct debugfs_blob_wrapper){ t_own, 8ul * frames * queues }; debugfs_create_blob("t_own", 0400, dbg, &b_own);
                b_tail = (struct debugfs_blob_wrapper){ t_tail, 8ul * frames * queues }; debugfs_create_blob("t_tail", 0400, dbg, &b_tail);
        }
        pr_info("harness[%s]: coherent=%d desc=%zu\n", label, dev_is_dma_coherent(&pdev->dev), sizeof(struct RxDescV3));
        if (!gate) return traffic(NULL);
        t = kthread_run(traffic, NULL, "harness");
        return PTR_ERR_OR_ZERO(t);
}

static void __exit h_exit(void)
{
        u32 i, k;

        WRITE_ONCE(stopping, true);
        wait_for_completion(&finished);
        debugfs_remove_recursive(dbg);
        rtnl_lock(); netdev_rx_handler_unregister(fdev); fdev->flags &= ~IFF_UP; clear_bit(__LINK_STATE_START, &fdev->state); rtnl_unlock();
        unregister_netdev(fdev);
        for (k = 0; k < queues; k++) {
                for (i = 0; i < NUM_RX_DESC; i++) {
                        struct rtl8125_rx_ring *ring = &ftp->rx_ring[k];
                        dma_addr_t a = GetRxBufferDmaPhyAddr(ring, i);

                        vunmap(qs[k].nc[i]);
                        dma_unmap_page_attrs(&pdev->dev, a, RX_BUF_SIZE, DMA_FROM_DEVICE, DMA_ATTR_SKIP_CPU_SYNC | DMA_ATTR_WEAK_ORDERING);
                        __free_pages(pfn_to_page(PHYS_PFN(a)), get_order(RX_BUF_SIZE));
                }
                dma_free_coherent(&pdev->dev, NUM_RX_DESC * sizeof(*qs[k].descs), qs[k].descs, qs[k].descs_dma);
                kfree(qs[k].tmpl);
        }
        kfree((void __force *)ftp->mmio_addr);
        free_netdev(fdev);
        platform_device_unregister(pdev); platform_driver_unregister(&h_driver);
        vfree(seen); vfree(t_own); vfree(t_tail);
}
module_init(h_init);
module_exit(h_exit);
