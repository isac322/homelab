// Runs the real rtl8125_rx_interrupt() against a fake NIC. Only for a throwaway
// arm64 VM with at least 4 CPUs: see run.sh.
// The fake NIC writes frames through a non-cacheable mapping, like
// non-coherent DMA, and can publish the descriptor before the frame's tail
// (late_ppm, late_ns, gran) or never write the tail (lost_ppm).
// It does not model PCIe, the RK3588 interconnect or several RX queues.
#include <linux/module.h>
#undef module_init
#undef module_exit
#define module_init(x)
#define module_exit(x)
#include "r8125_real.c"
#include <linux/platform_device.h>
#include <linux/kthread.h>
#include <linux/crc32.h>
#include <linux/vmalloc.h>
#undef module_init
#undef module_exit
#define module_init(fn) int init_module(void) __attribute__((alias(#fn)));
#define module_exit(fn) void cleanup_module(void) __attribute__((alias(#fn)));

static uint frames = 1000000; module_param(frames, uint, 0444);
static uint late_ppm; module_param(late_ppm, uint, 0444);
static uint late_ns = 1000; module_param(late_ns, uint, 0444);
static uint gran = 32; module_param(gran, uint, 0444);
static uint lost_ppm; module_param(lost_ppm, uint, 0444);
static uint vlan_ppm; module_param(vlan_ppm, uint, 0444);
static uint runt_ppm; module_param(runt_ppm, uint, 0444);
static uint nofcs; module_param(nofcs, uint, 0444);   /* NIC that stores no valid FCS */
static uint flen; module_param(flen, uint, 0444);     /* 0 = random 64..1514 */
static uint gap_ns; module_param(gap_ns, uint, 0444);
static uint rxall; module_param(rxall, uint, 0444);
static char *label = ""; module_param(label, charp, 0444);

static struct platform_device *pdev;
static struct net_device *fdev;
static struct rtl8125_private *ftp;
static void *nc[NUM_RX_DESC];
static struct RxDescV3 *descs;
static dma_addr_t descs_dma;
static u8 *tmpl;
static bool stop_poll;
static u64 n_ok, n_corrupt, n_len, n_csum, n_late, n_lost, n_vlan, n_runt, n_corrupt_vlan;
static u64 poll_ns, poll_pkts, poll_max_ns;
static u8 *seen; /* 0 none, 1 normal, 2 late, 3 lost, 4 vlan, 5 runt ; high bit = delivered */

static inline u8 pat(u32 seq, u32 i) { return (u8)((seq * 2654435761u >> 8) + i * 31 + (i >> 5) * (seq | 1)); }

static u32 frame_len_of(u32 seq)
{
        return flen ? flen : 64 - 4 + (seq * 2654435761u >> 7) % (1514 - 60 + 1);
}

static rx_handler_result_t handler(struct sk_buff **pskb)
{
        struct sk_buff *skb = *pskb;
        const u8 *d;
        u32 seq, len, i, exp;
        bool bad = false;

        if (skb->protocol != htons(0x88B5))
                return RX_HANDLER_PASS;
        d = skb_mac_header(skb); len = skb->len + ETH_HLEN;
        seq = get_unaligned_be32(d + 14);
        if (seq >= frames) { n_corrupt++; goto out; }
        exp = frame_len_of(seq);
        if (len != exp) { n_len++; goto out; }
        if (skb->ip_summed != CHECKSUM_NONE) n_csum++;
        for (i = 18; i < len; i++)
                if (d[i] != pat(seq, i)) { bad = true; break; }
        if (bad) { if ((seen[seq] & 0x7f) == 4) n_corrupt_vlan++; else n_corrupt++; }
        else n_ok++;
        seen[seq] |= 0x80;
out:
        consume_skb(skb);
        return RX_HANDLER_CONSUMED;
}

static int fpoll(struct napi_struct *napi, int budget)
{
        u64 t = ktime_get_ns(), d;
        int n = rtl8125_rx_interrupt(ftp, 0, budget);

        d = ktime_get_ns() - t;
        if (n) { poll_ns += d; poll_pkts += n; if (d > poll_max_ns) poll_max_ns = d; }
        if (READ_ONCE(stop_poll) && n < budget) { napi_complete_done(napi, n); return n; }
        return budget; /* keep polling: the freshest descriptor is taken at once */
}

static void kick(void *unused) { napi_schedule(&ftp->napi[0]); }

static int nic(void *unused)
{
        u32 seq, slot = 0;

        for (seq = 0; seq < frames; seq++, slot = (slot + 1) % NUM_RX_DESC) {
                struct RxDescV3 *d = &descs[slot];
                u8 *b = nc[slot];
                u32 len = frame_len_of(seq), tot = len + 4, i, crc, tail = 0, st, opts2 = 0;
                u32 r = get_random_u32() % 1000000;
                unsigned long to = jiffies + 5 * HZ;
                u8 kind = 1;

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
                if (r < late_ppm) kind = 2;
                else if (r < late_ppm + lost_ppm) kind = 3;
                else if (r < late_ppm + lost_ppm + vlan_ppm) { kind = 4; opts2 = RxVlanTag | 0x0a00; put_unaligned_le32(~crc, tmpl + len); }
                else if (r < late_ppm + lost_ppm + vlan_ppm + runt_ppm) { kind = 5; tot = r % 18; }
                if (kind == 2 || kind == 3) { tail = tot % gran; if (!tail) tail = gran; }
                seen[seq] = kind;
                memcpy(b, tmpl, tot - tail);
                d->RxDescNormalDDWord4.opts2 = cpu_to_le32(opts2);
                dma_wmb();
                st = tot | FirstFrag_V3 | LastFrag_V3 | (le32_to_cpu(d->RxDescNormalDDWord4.opts1) & RingEnd);
                WRITE_ONCE(d->RxDescNormalDDWord4.opts1, cpu_to_le32(st));
                if (kind == 2) { ndelay(late_ns); memcpy(b + tot - tail, tmpl + tot - tail, tail); wmb(); n_late++; }
                if (kind == 3) n_lost++;
                if (kind == 4) n_vlan++;
                if (kind == 5) n_runt++;
                if (gap_ns) ndelay(gap_ns);
                if (!(seq & 1023)) cond_resched();
        }
        return 0;
}

static const struct net_device_ops fops = { .ndo_start_xmit = NULL };
static const struct ethtool_ops eops = {
        .get_strings = rtl8125_get_strings, .get_sset_count = rtl8125_get_sset_count,
        .get_ethtool_stats = rtl8125_get_ethtool_stats,
};

static int __init h_init(void)
{
        struct task_struct *t;
        u32 i, missing[6] = {0};
        int rc = -ENOMEM;

        /* A frame and its FCS must fit the 2048-byte template. */
        if (!is_power_of_2(gran) || !frames || (flen && (flen < 60 || flen > 2044)))
                return -EINVAL;

        pdev = platform_device_register_simple("r8125h", -1, NULL, 0);
        if (IS_ERR(pdev)) return PTR_ERR(pdev);
        pdev->dev.dma_mask = &pdev->dev.coherent_dma_mask;
        dma_set_mask_and_coherent(&pdev->dev, DMA_BIT_MASK(64));
        fdev = alloc_etherdev(sizeof(*ftp));
        ftp = netdev_priv(fdev); ftp->dev = fdev; ftp->device = &pdev->dev;
        ftp->mmio_addr = (void __iomem *)kzalloc(PAGE_SIZE * 4, GFP_KERNEL);
        ftp->RxDescType = RX_DESC_RING_TYPE_3; ftp->flags = EnableRss | EnablePtp;
        ftp->num_rx_rings = 1; ftp->msg_enable = 0;
        strscpy(fdev->name, "fake0", IFNAMSIZ); eth_hw_addr_random(fdev);
        fdev->netdev_ops = &fops; fdev->ethtool_ops = &eops;
        netif_napi_add(fdev, &ftp->napi[0], fpoll);
        if (register_netdev(fdev)) return -EIO;
        if (rxall) fdev->features |= NETIF_F_RXALL;
        rtnl_lock(); rc = netdev_rx_handler_register(fdev, handler, NULL); fdev->flags |= IFF_UP; set_bit(__LINK_STATE_START, &fdev->state); rtnl_unlock();
        descs = dma_alloc_coherent(&pdev->dev, NUM_RX_DESC * sizeof(*descs), &descs_dma, GFP_KERNEL);
        ftp->rx_ring[0].RxDescArray = (struct RxDesc *)descs;
        tmpl = kzalloc(2048, GFP_KERNEL); seen = vzalloc(frames);
        for (i = 0; i < NUM_RX_DESC; i++) {
                struct page *pg[1];
                if (rtl8125_alloc_rx_buffer_page(ftp, 0, i)) return -ENOMEM;
                pg[0] = pfn_to_page(PHYS_PFN(ftp->rx_ring[0].RxBufferDmaPhyAddr[i]));
                nc[i] = vmap(pg, 1, VM_MAP, pgprot_writecombine(PAGE_KERNEL));
        }
        pr_info("harness[%s]: coherent=%d desc=%zu\n", label, dev_is_dma_coherent(&pdev->dev), sizeof(*descs));
        napi_enable(&ftp->napi[0]);
        smp_call_function_single(2, kick, NULL, 1);
        t = kthread_create(nic, NULL, "fakenic"); kthread_bind(t, 3); get_task_struct(t); wake_up_process(t);
        while (!READ_ONCE(t->exit_state)) msleep(20);
        put_task_struct(t);
        msleep(100); WRITE_ONCE(stop_poll, true); msleep(50);
        napi_disable(&ftp->napi[0]);
        for (i = 0; i < frames; i++) if (!(seen[i] & 0x80)) missing[seen[i] & 7]++;
        pr_info("harness[%s]: frames=%u ok=%llu CORRUPT=%llu badlen=%llu csum_trusted=%llu | injected late=%llu lost=%llu vlan=%llu runt=%llu | not delivered: normal=%u late=%u lost=%u vlan=%u runt=%u | corrupt_vlan=%llu | ns/pkt=%llu max_poll_us=%llu\n",
                label, frames, n_ok, n_corrupt, n_len, n_csum, n_late, n_lost, n_vlan, n_runt,
                missing[1], missing[2], missing[3], missing[4], missing[5], n_corrupt_vlan, poll_pkts ? poll_ns / poll_pkts : 0, poll_max_ns / 1000);
        return 0;
}

static void __exit h_exit(void)
{
        u32 i;
        rtnl_lock(); netdev_rx_handler_unregister(fdev); fdev->flags &= ~IFF_UP; clear_bit(__LINK_STATE_START, &fdev->state); rtnl_unlock();
        for (i = 0; i < NUM_RX_DESC; i++) {
                vunmap(nc[i]);
                __free_pages(pfn_to_page(PHYS_PFN(ftp->rx_ring[0].RxBufferDmaPhyAddr[i])), get_order(RX_BUF_SIZE));
        }
        dma_free_coherent(&pdev->dev, NUM_RX_DESC * sizeof(*descs), descs, descs_dma);
        netif_napi_del(&ftp->napi[0]);
        kfree((void __force *)ftp->mmio_addr); unregister_netdev(fdev); free_netdev(fdev);
        platform_device_unregister(pdev); kfree(tmpl); vfree(seen);
}
module_init(h_init);
module_exit(h_exit);
