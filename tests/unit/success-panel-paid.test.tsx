// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * Status checkout berubah sendiri begitu pembayaran lunas.
 *
 * SDK Durianpay tidak pernah memberi tahu halaman ini (lihat success-panel),
 * jadi panel inilah yang menanyakan statusnya.
 */
const getPaymentStatus = vi.fn();
vi.mock('@/server/actions/payment-status', () => ({
  getPaymentStatus: (...a: unknown[]) => getPaymentStatus(...a),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/checkout' }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { SuccessPanel } = await import('@/features/checkout/components/steps/success-panel');

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  getPaymentStatus.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const MODAL = { order_id: 'ord_x', access_token: 'tok', customer_id: null, sandbox: true };
const render = (paymentModal: typeof MODAL | null) =>
  act(() =>
    root.render(
      <SuccessPanel
        orderNumber="IA-202611-0001"
        paymentModal={paymentModal}
        phone="0812-3456-7890"
        waHref="https://wa.me/"
      />,
    ),
  );
const sdkScript = () =>
  document.head.querySelector<HTMLScriptElement>('script[src*="js.durianpay.id"]');

// Urutannya disengaja: promise pemuat SDK hidup di tingkat modul. Tes gagal-muat
// lebih dulu (mengosongkannya), tes polling terakhir (script-nya dibiarkan menggantung).
describe('status pembayaran checkout', () => {
  it('langsung memuat modal Durianpay tanpa klik, dan beralih ke WhatsApp bila gagal', async () => {
    render(MODAL);
    expect(sdkScript()?.src).toBe('https://js.durianpay.id/sandbox/0.1.55/durianpay.min.js');
    expect(host.textContent).toContain('Membuka pembayaran');
    expect(host.textContent).not.toContain('Nomor pesanan (simpan untuk melacak)');
    expect(host.textContent).not.toContain('Bayar Sekarang');

    await act(async () => sdkScript()!.onerror!(new Event('error')));
    expect(host.textContent).toContain('Pembayaran online belum bisa dibuka.');
    expect(host.textContent).toContain('Hubungi admin');
  });

  it('tidak bertanya apa pun bila tidak ada pembayaran online', async () => {
    render(null);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(getPaymentStatus).not.toHaveBeenCalled();
    expect(sdkScript()).toBeNull();
  });

  it('berganti ke "Pembayaran ... diterima" begitu status lunas', async () => {
    getPaymentStatus.mockResolvedValueOnce('unpaid').mockResolvedValue('paid');
    render(MODAL);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(host.textContent).toContain('Membuka pembayaran');

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(host.textContent).toContain('Pembayaran diterima');
    // Kunci yang dipakai sama dengan halaman Lacak: 4 digit akhir HP.
    expect(getPaymentStatus).toHaveBeenCalledWith('IA-202611-0001', '7890');

    await act(async () => sdkScript()!.onerror!(new Event('error')));
  });

  it('membuka modal otomatis, lalu Escape menutupnya dan pembayaran bisa dicoba lagi', async () => {
    const checkout = vi.fn(() => {
      const frame = document.createElement('iframe');
      frame.id = 'dpay-checkout-modal-iframe-test';
      document.body.appendChild(frame);
    });
    (
      window as unknown as {
        Durianpay: { init: () => { checkout: typeof checkout } };
      }
    ).Durianpay = { init: () => ({ checkout }) };

    render(MODAL);
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(checkout).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Menunggu pembayaran');

    await act(async () =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    );
    expect(host.textContent).toContain('Pembayaran belum selesai');
    expect(document.querySelector('iframe[id^="dpay-checkout-modal-iframe-"]')).toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button')?.click();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(checkout).toHaveBeenCalledTimes(2);

    await act(async () =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })),
    );
  });
});
