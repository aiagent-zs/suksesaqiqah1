/**
 * Durianpay — dipanggil hanya dari server (server action & route webhook).
 *
 * Sandbox dan live beda kunci sekaligus beda host (API maupun halaman bayar):
 * kunci `dp_test_` ditolak (401) di host live, dan link sandbox tidak dikenal
 * di `links.`, jadi keduanya dipilih dari awalan kuncinya. Auth-nya Basic
 * dengan kunci sebagai username dan password kosong.
 */
export const sandbox = () => process.env.DURIANPAY_SECRET_KEY?.startsWith('dp_test_') ?? false;

/** Durianpay tidak menjawab dengan benar (5xx, 429, jaringan, timeout): coba lagi nanti. */
export class DurianpayUnavailableError extends Error {}

async function dpFetch(path: string, init?: RequestInit): Promise<Record<string, unknown> | null> {
  const key = process.env.DURIANPAY_SECRET_KEY;
  if (!key) return null;
  const host = sandbox() ? 'api-sandbox.durianpay.id' : 'api.durianpay.id';
  let res: Response;
  try {
    res = await fetch(`https://${host}/v1${path}`, {
      ...init,
      headers: {
        Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    throw new DurianpayUnavailableError(`${init?.method ?? 'GET'} ${path}: ${String(err)}`);
  }
  if (!res.ok) {
    // Isi penolakannya ikut dicatat: di situ Durianpay menyebut field mana yang
    // salah, sementara kode status saja tidak membedakan kunci salah dari payload salah.
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    console.error(`[durianpay] ${init?.method ?? 'GET'} ${path} → ${res.status} ${detail}`);
    // 4xx = permintaan ditolak permanen; 429 dan 5xx = Durianpay sedang bermasalah.
    if (res.status === 429 || res.status >= 500) {
      throw new DurianpayUnavailableError(`${path} → ${res.status}`);
    }
    return null;
  }
  const body = (await res.json()) as Record<string, unknown>;
  // Sebagian respons dibungkus `data`, sebagian tidak — keduanya diterima.
  return (body.data as Record<string, unknown> | undefined) ?? body;
}

/** `0812-3456 789` → `08123456789`; `+62 812…` → `+62812…`. Durianpay hanya menerima dua bentuk itu. */
export function normalizeMobile(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('62')) return `+${digits}`;
  if (digits.startsWith('0')) return digits;
  return null;
}

/**
 * Isi `POST /v1/orders`.
 *
 * Tanpa `is_payment_link`: order payment link membuat modal checkout memulai
 * dari halaman ringkasan pesanan dan berakhir di halaman sukses ala payment
 * link, dua langkah yang mengulang apa yang sudah dilihat pemesan di form.
 *
 * `items` wajib untuk metode LinkAja dan BNPL (docs Create Order); tanpanya
 * metode itu gagal di halaman bayar sementara DANA tetap jalan. Satu baris
 * seharga total, bukan rincian per paket: jumlah rincian yang tidak pas dengan
 * `amount` (pembulatan, nasi box) membuat Durianpay menolak ordernya.
 */
export function orderPayload(order: {
  order_number: string;
  total_amount: number;
  name: string;
  phone: string;
  email?: string | null;
}) {
  const amount = String(Math.round(order.total_amount));
  const mobile = normalizeMobile(order.phone);
  return {
    amount,
    currency: 'IDR',
    payment_option: 'full_payment',
    order_ref_id: order.order_number,
    customer: {
      given_name: order.name,
      ...(mobile ? { mobile } : {}),
      ...(order.email ? { email: order.email } : {}),
    },
    items: [{ name: `Pesanan ${order.order_number}`, qty: 1, price: amount }],
  };
}

/**
 * Yang dibutuhkan `Durianpay.init()` di browser untuk membuka modal checkout
 * (docs "Quick Start: JavaScript"): `id` dan `access_token` dari respons
 * `POST /v1/orders`. `access_token` memang dirancang untuk dikirim ke klien.
 */
export type DurianpayModal = {
  order_id: string;
  access_token: string;
  customer_id: string | null;
  sandbox: boolean;
};

/**
 * Buat order Durianpay untuk satu pesanan (pelunasan penuh).
 *
 * `order_ref_id` = nomor order kita, dan dari situlah webhook menemukan
 * order-nya kembali. `null` bila kunci belum diisi atau Durianpay menolak:
 * order sudah tersimpan, jadi pemesan tetap bisa dilayani lewat WhatsApp.
 */
export async function createCheckoutOrder(order: {
  order_number: string;
  total_amount: number;
  name: string;
  phone: string;
  email?: string | null;
}): Promise<{ payment_modal: DurianpayModal | null }> {
  try {
    const data = await dpFetch('/orders', {
      method: 'POST',
      body: JSON.stringify(orderPayload(order)),
    });
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
    const orderId = str(data?.id);
    const token = str(data?.access_token);
    return {
      payment_modal:
        orderId && token
          ? {
              order_id: orderId,
              access_token: token,
              customer_id: str(data?.customer_id),
              sandbox: sandbox(),
            }
          : null,
    };
  } catch (err) {
    console.error('[durianpay] gagal membuat order', err);
    return { payment_modal: null };
  }
}

export type VerifiedPayment = {
  payId: string;
  orderNumber: string;
  amount: number;
  method: string;
};

/**
 * Tanya ulang Durianpay soal satu pembayaran — isi webhook tidak dipercaya.
 *
 * Siapa pun bisa menembak URL webhook dengan JSON karangan; yang tidak bisa
 * mereka palsukan adalah jawaban API Durianpay atas kunci rahasia kita. Jadi
 * yang dipakai dari webhook hanya `pay_...`-nya, sisanya dibaca dari sumbernya.
 *
 * `null` = ditolak permanen. Melempar `DurianpayUnavailableError` bila
 * Durianpay tidak bisa ditanya sekarang, supaya webhook dijawab 500 dan diulang.
 */
export async function fetchCompletedPayment(payId: string): Promise<VerifiedPayment | null> {
  if (!/^pay_[A-Za-z0-9]+$/.test(payId)) return null;
  // Tanpa `expand` endpoint detail menjawab 404 (teruji di sandbox, 2026-10-30);
  // `expand=order` sekaligus membawa `order_ref_id`, jadi cukup satu panggilan.
  const payment = await dpFetch(`/payments/${payId}?expand=order`);
  // Alasannya dicatat: tanpa ini log hanya berbunyi "tidak terverifikasi", dan
  // pembayaran sandbox yang tak kunjung lunas tidak bisa dilacak sebabnya.
  if (!payment) {
    console.warn(`[durianpay] ${payId} tidak ditemukan di host ${sandbox() ? 'sandbox' : 'live'}`);
    return null;
  }
  if (payment.status !== 'completed') {
    console.warn(`[durianpay] ${payId} berstatus "${String(payment.status)}", bukan completed`);
    return null;
  }

  const order = payment.order as Record<string, unknown> | undefined;
  const orderNumber = order?.order_ref_id;
  if (typeof orderNumber !== 'string' || !orderNumber) {
    // `expand=order` baru teruji di sandbox; kalau bentuk live berbeda, log ini
    // yang menunjukkannya, dan Durianpay mengulang alih-alih uangnya hilang.
    throw new DurianpayUnavailableError(
      `order_ref_id tidak ada pada ${payId}; kunci: ${Object.keys(payment).join(',')}`,
    );
  }

  return {
    payId,
    orderNumber,
    amount: Number(payment.amount),
    method: String(payment.method_id ?? payment.payment_method ?? ''),
  };
}

/**
 * Pelunasan penuh: nominal harus pas dengan total order (dibulatkan sama
 * seperti saat link dibuat), dan order masih bisa menerima pembayaran.
 */
export function paymentMatchesOrder(
  amount: number,
  order: { total_amount: number; payment_status: string; status?: string; deleted_at?: string | null },
): boolean {
  return (
    order.payment_status !== 'paid' &&
    order.status !== 'cancelled' &&
    !order.deleted_at &&
    Number.isFinite(amount) &&
    Math.round(amount) === Math.round(Number(order.total_amount))
  );
}
