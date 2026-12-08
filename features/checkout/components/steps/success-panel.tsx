'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { CheckCircle2, Loader2, MessageCircle } from 'lucide-react';
import { channelFromPath, channelHref } from '@/lib/brand';
import { getPaymentStatus } from '@/server/actions/payment-status';
import type { DurianpayModal } from '@/features/payments/durianpay';

/** Jeda antar-pertanyaan saat tab terlihat. */
const POLL_MS = 5_000;
/** Berhenti bertanya sesudah ini; pemesan masih punya tombol Lacak. */
const POLL_MAX_MS = 30 * 60 * 1000;

type DurianpayCheckout = { checkout: () => void };
declare global {
  interface Window {
    Durianpay?: { init: (options: Record<string, unknown>) => DurianpayCheckout };
  }
}

/**
 * URL script Durian Checkout. Docs "Quick Start: JavaScript" tidak memuatnya
 * (blok kodenya kosong); diambil dari plugin WooCommerce resmi Durianpay
 * (github.com/durianpay/durianpay-woocommerce, v2.0.0), yang memilih script
 * dan `environment` dari awalan kunci, sama seperti `sandbox()` di server.
 */
const SDK_URL = {
  live: 'https://js.durianpay.id/0.1.52/durianpay.min.js',
  sandbox: 'https://js.durianpay.id/sandbox/0.1.55/durianpay.min.js',
};

let sdkLoading: Promise<void> | null = null;
function loadSdk(sandbox: boolean): Promise<void> {
  if (window.Durianpay) return Promise.resolve();
  // Script-nya membawa regenerator-runtime: `regeneratorRuntime = r` gagal di
  // strict mode bila globalnya belum ada, lalu jatuh ke `Function(...)` yang
  // ditolak CSP produksi (tanpa 'unsafe-eval') sehingga `Durianpay` tak pernah
  // terdefinisi. Dengan properti yang sudah ada, baris pertama itu berhasil.
  const w = window as unknown as { regeneratorRuntime?: unknown };
  if (!('regeneratorRuntime' in w)) w.regeneratorRuntime = undefined;
  sdkLoading ??= new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = sandbox ? SDK_URL.sandbox : SDK_URL.live;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      sdkLoading = null;
      el.remove();
      reject(new Error('durianpay sdk gagal dimuat'));
    };
    document.head.appendChild(el);
  });
  return sdkLoading;
}

/**
 * Perilaku SDK yang dibaca dari script-nya (0.1.52 / 0.1.55), tidak ada di docs:
 * - `Durianpay.init` singleton: panggilan kedua mengembalikan instance pertama
 *   beserta config dan callback-nya, jadi callback dialirkan lewat `onModalDone`.
 * - `checkout()` yang dipanggil lagi sebelum iframe selesai dimuat menumpuk
 *   iframe kedua; saat selesai SDK hanya membuang satu dan sekaligus mencabut
 *   listener pesannya, sehingga sisanya menutupi layar tanpa bisa diklik.
 *
 * Perilaku halaman checkout Durianpay di dalam iframe (diuji di sandbox,
 * 2026-11-18): tombol X dan halaman sukses memberi tahu halaman ini lewat
 * `postMessage(pesan, instance.config.merchant_config.origin)`, padahal
 * instance-nya hanya punya `_config`. Target origin-nya jadi `undefined` dan
 * browser membuang pesannya, sehingga `onClose`/`onSuccess` tidak pernah
 * terpanggil. Yang tetap jalan:
 * - `redirect_url`: sesudah lunas, iframe memindahkan halaman induk ke
 *   `${redirect_url}?status=completed&payment_id=…` (dibaca lewat `getConfig()`).
 * - Tombol tutup milik kita sendiri di atas iframe, untuk batal.
 * Callback tetap dipasang supaya otomatis jalan bila Durianpay membetulkannya.
 */
const MODAL_IFRAME = 'iframe[id^="dpay-checkout-modal-iframe-"]';
const CLOSE_BTN_ID = 'dpay-checkout-close';
let dpay: { orderId: string; checkout: DurianpayCheckout } | null = null;
let onModalDone: (success: boolean) => void = () => {};

function cleanupModal() {
  try {
    // Jalan tutup SDK sendiri: mengosongkan status iframe-nya supaya
    // `checkout()` berikutnya membuat modal baru, bukan mengembalikan yang lama.
    (dpay?.checkout as { _closeCheckout?: () => void } | undefined)?._closeCheckout?.();
  } catch {
    // Iframe sudah dibuang SDK lebih dulu.
  }
  document.querySelectorAll(MODAL_IFRAME).forEach((el) => el.remove());
  document.getElementById(CLOSE_BTN_ID)?.remove();
  document.body.style.removeProperty('overflow');
  document.body.style.removeProperty('height');
}

/** Ditempel ke body sesudah iframe: z-index sama, urutan DOM belakangan menang. */
function addCloseButton() {
  if (document.getElementById(CLOSE_BTN_ID)) return;
  const btn = document.createElement('button');
  btn.id = CLOSE_BTN_ID;
  btn.type = 'button';
  btn.textContent = '✕  Tutup';
  btn.setAttribute('aria-label', 'Tutup halaman pembayaran');
  btn.setAttribute(
    'style',
    'position:fixed;top:16px;right:16px;z-index:2147483647;padding:10px 16px;' +
      'border:0;border-radius:8px;background:#fff;color:#171717;font:600 14px/1 system-ui,sans-serif;' +
      'box-shadow:0 2px 8px rgba(0,0,0,.25);cursor:pointer',
  );
  btn.onclick = () => onModalDone(false);
  document.body.appendChild(btn);
}

/**
 * Muat SDK lalu buka modal. `onDone` dipanggil sekali saat modal ditutup
 * (tombol tutup kita atau callback SDK), atau bila iframe tak kunjung muncul.
 */
async function openDurianpayModal(
  modal: DurianpayModal,
  opts: {
    phone: string;
    redirectUrl: string;
    onReady: () => void;
    onDone: (success: boolean) => void;
  },
) {
  await loadSdk(modal.sandbox);
  const sdk = window.Durianpay as NonNullable<Window['Durianpay']> & { _instance?: unknown };
  if (dpay?.orderId !== modal.order_id) {
    // Pesanan kedua tanpa muat ulang halaman: singleton masih memegang
    // order pertama, dan `reInitialize` milik SDK tidak mengosongkannya.
    sdk._instance = undefined;
    dpay = {
      orderId: modal.order_id,
      checkout: sdk.init({
        locale: 'id',
        environment: modal.sandbox ? 'sandbox' : 'production',
        access_key: modal.access_token,
        site_name: window.location.hostname,
        // Absolut: yang memindahkan halaman adalah skrip di origin Durianpay.
        // Akhiran `&dp=` menampung `?status=…` yang ditempel Durianpay begitu
        // saja, supaya parameter sebelumnya tetap utuh.
        redirect_url: opts.redirectUrl,
        container_elem: 'dpay-checkout',
        order_info: {
          id: modal.order_id,
          customer_info: { id: modal.customer_id ?? '', phone: opts.phone },
        },
        onSuccess: () => onModalDone(true),
        onClose: () => onModalDone(false),
        // Pembayaran gagal: modal tetap terbuka supaya pemesan bisa mencoba
        // metode lain, jadi tombol bayar tidak dibuka di sini.
        onFailure: () => {},
      }),
    };
  }

  let finished = false;
  let waitIframe: ReturnType<typeof setInterval> | null = null;
  function finish(success: boolean) {
    if (finished) return;
    finished = true;
    if (waitIframe) clearInterval(waitIframe);
    window.removeEventListener('keydown', onKeyDown);
    cleanupModal();
    opts.onDone(success);
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  }

  onModalDone = finish;
  window.addEventListener('keydown', onKeyDown);
  try {
    dpay.checkout.checkout();
  } catch (error) {
    finish(false);
    throw error;
  }

  // Tombol tutup muncul begitu iframe tampil (SDK menyembunyikannya sampai
  // selesai dimuat). Order gagal dimuat di dalam SDK (galatnya tidak sampai
  // ke sini): tanpa iframe setelah 15 detik, selesai.
  const startedAt = Date.now();
  waitIframe = setInterval(() => {
    const frame = document.querySelector<HTMLIFrameElement>(MODAL_IFRAME);
    if (frame && frame.style.display !== 'none') {
      if (waitIframe) clearInterval(waitIframe);
      waitIframe = null;
      addCloseButton();
      opts.onReady();
    } else if (Date.now() - startedAt > 15_000) {
      finish(false);
    }
  }, 200);
}

/**
 * Layar setelah pesanan tercatat, dipakai checkout aqiqah dan katering.
 *
 * Modal Durian Checkout terbuka sendiri begitu panel ini tampil: pemesan
 * sudah memeriksa pesanannya di form, jadi tidak ada tombol "Bayar" yang
 * harus ditekan lagi. Panel ini yang tersisa bila modal ditutup, untuk membuka
 * ulang atau beralih ke WhatsApp (juga jalan keluarnya bila script gagal dimuat).
 * Yang mencatat lunas tetap webhook (`onSuccess` di browser bisa dipalsukan),
 * jadi panel ini menanyakan status tiap beberapa detik.
 */
export function SuccessPanel({
  orderNumber,
  paymentModal = null,
  phone,
  waHref,
}: {
  orderNumber: string;
  /** Bahan modal Durianpay; kosong berarti pembayaran diurus admin lewat WhatsApp. */
  paymentModal?: DurianpayModal | null;
  /** Nomor HP pemesan; 4 digit akhirnya kunci yang sama dengan halaman Lacak. */
  phone: string;
  waHref: string;
}) {
  const [paid, setPaid] = useState(false);
  const channel = channelFromPath(usePathname() ?? '/');
  const phoneLast4 = phone.replace(/\D/g, '').slice(-4);

  /** Modal sedang terbuka (atau sedang dibuka otomatis saat panel tampil). */
  const [opening, setOpening] = useState(Boolean(paymentModal));
  const [modalVisible, setModalVisible] = useState(false);
  /** Script modal gagal dimuat: pembayaran beralih ke WhatsApp admin. */
  const [modalFailed, setModalFailed] = useState(false);
  const checkNow = useRef<() => void>(() => {});
  const autoOpened = useRef(false);
  const modalReady = Boolean(paymentModal) && !modalFailed;
  const canPay = modalReady;

  useEffect(() => {
    if (!canPay || paid) return;
    const startedAt = Date.now();
    let busy = false;

    async function check() {
      if (busy || document.visibilityState !== 'visible') return;
      if (Date.now() - startedAt > POLL_MAX_MS) return;
      busy = true;
      try {
        if ((await getPaymentStatus(orderNumber, phoneLast4)) === 'paid') setPaid(true);
      } catch {
        // Jaringan putus sesaat: pertanyaan berikutnya mencoba lagi.
      } finally {
        busy = false;
      }
    }

    checkNow.current = check;
    const timer = setInterval(check, POLL_MS);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [orderNumber, phoneLast4, canPay, paid]);

  /** Tidak menyentuh state sebelum await: dipanggil juga dari efek di bawah. */
  async function launch(modal: DurianpayModal) {
    try {
      await openDurianpayModal(modal, {
        phone,
        redirectUrl: `${window.location.origin}${channelHref(
          channel,
          `/lacak?nomor=${encodeURIComponent(orderNumber)}&hp=${phoneLast4}&dp=`,
        )}`,
        onReady: () => setModalVisible(true),
        onDone: (success) => {
          setOpening(false);
          setModalVisible(false);
          if (success) checkNow.current();
        },
      });
    } catch (error) {
      console.error('[durianpay] gagal membuka modal pembayaran', error);
      setOpening(false);
      setModalVisible(false);
      setModalFailed(true);
    }
  }

  function openModal() {
    if (!paymentModal || opening || document.querySelector(MODAL_IFRAME)) return;
    // Tombol terkunci sampai modal ditutup, bukan sekadar beberapa detik.
    setOpening(true);
    setModalVisible(false);
    void launch(paymentModal);
  }

  // Langsung ke pembayaran. Ref, bukan state: efek ganda StrictMode tidak boleh
  // membuka dua modal.
  useEffect(() => {
    if (!paymentModal || autoOpened.current) return;
    autoOpened.current = true;
    void launch(paymentModal);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sekali per panel
  }, []);

  const lacakHref = channelHref(channel, `/lacak?nomor=${encodeURIComponent(orderNumber)}`);

  return (
    <section
      aria-labelledby="payment-status-title"
      aria-live="polite"
      aria-busy={opening && !modalVisible}
      className="mx-auto flex min-h-56 max-w-xl flex-col items-center justify-center gap-4 px-4 py-10 text-center"
    >
      <div id="dpay-checkout" />
      {paid ? (
        <>
          <CheckCircle2 className="text-success size-10" aria-hidden />
          <div>
            <h2 id="payment-status-title" className="text-ink text-xl font-bold">
              Pembayaran diterima
            </h2>
            <p className="text-ink-muted mt-1 text-sm">
              Pesanan {orderNumber} sudah lunas.
            </p>
          </div>
          <Link href={lacakHref} className="btn btn-primary btn-lg">
            Lacak pesanan
          </Link>
        </>
      ) : modalReady ? (
        <>
          {opening && !modalVisible ? (
            <Loader2 className="text-primary size-7 animate-spin" aria-hidden />
          ) : null}
          <div>
            <h2 id="payment-status-title" className="text-ink text-xl font-bold">
              {opening
                ? modalVisible
                  ? 'Menunggu pembayaran'
                  : 'Membuka pembayaran'
                : 'Pembayaran belum selesai'}
            </h2>
            <p role="status" className="text-ink-muted mt-1 text-sm">
              {opening
                ? modalVisible
                  ? 'Selesaikan pembayaran di jendela Durianpay. Status pesanan akan diperbarui otomatis.'
                  : 'Jendela pembayaran sedang disiapkan.'
                : `Pesanan ${orderNumber} masih tersimpan. Anda bisa mencoba lagi atau melanjutkan lewat WhatsApp.`}
            </p>
          </div>
          {!opening && (
            <div className="flex flex-wrap justify-center gap-3">
              <button type="button" onClick={openModal} className="btn btn-primary btn-lg">
                Buka pembayaran
              </button>
              <a
                href={waHref}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-outline btn-lg"
              >
                <MessageCircle className="size-4 shrink-0" aria-hidden />
                Hubungi admin
              </a>
            </div>
          )}
        </>
      ) : (
        <>
          <h2 id="payment-status-title" className="text-ink text-xl font-bold">
            Pesanan sudah tercatat
          </h2>
          <p role="status" className="text-ink-muted max-w-sm text-sm">
            Pembayaran online belum bisa dibuka. Hubungi admin untuk menyelesaikan pesanan{' '}
            {orderNumber}.
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            <a
              href={waHref}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary btn-lg"
            >
              <MessageCircle className="size-4 shrink-0" aria-hidden />
              Hubungi admin
            </a>
            <Link href={lacakHref} className="btn btn-outline btn-lg">
              Lacak pesanan
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
