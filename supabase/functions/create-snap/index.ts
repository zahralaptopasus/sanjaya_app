import { withSupabase } from 'npm:@supabase/server@1';

type ItemDetail = {
  id: string;
  price: number;
  quantity: number;
  name: string;
};

const MIDTRANS_SERVER_KEY = Deno.env.get('MIDTRANS_SERVER_KEY') ?? '';
const IS_PRODUCTION =
  Deno.env.get('MIDTRANS_IS_PRODUCTION') === 'true' ||
  Deno.env.get('MIDTRANS_IS_SANDBOX') === 'false';
const IS_SANDBOX = !IS_PRODUCTION;
const MIDTRANS_BASE_URL = IS_SANDBOX
  ? 'https://api.sandbox.midtrans.com/v2'
  : 'https://api.midtrans.com/v2';

export default {
  fetch: withSupabase({ auth: 'user' }, async (req: Request, ctx: any) => {
    if (req.method !== 'POST') {
      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    try {
      const { order_id } = await req.json();
      if (!order_id) {
        return Response.json({ error: 'order_id diperlukan' }, { status: 400 });
      }

      const { data: order, error: orderError } = await ctx.supabase
        .from('orders')
        .select('id, user_id, total, discount, shipping_cost, shipping_name, shipping_phone')
        .eq('id', order_id)
        .maybeSingle();

      if (orderError || !order) {
        return Response.json({ error: 'Order tidak ditemukan' }, { status: 404 });
      }

      const { data: items, error: itemsError } = await ctx.supabase
        .from('order_items')
        .select('product_id, name, qty, price')
        .eq('order_id', order_id);

      if (itemsError) {
        return Response.json({ error: 'Gagal mengambil item order' }, { status: 500 });
      }

      const item_details: ItemDetail[] = (items ?? []).map((item: any) => ({
        id: String(item.product_id),
        price: Number(item.price),
        quantity: Number(item.qty),
        name: String(item.name ?? 'Produk'),
      }));

      const subtotal = item_details.reduce(
        (sum: number, item: ItemDetail) => sum + item.price * item.quantity,
        0
      );
      const shippingCost = Math.max(0, Number(order.shipping_cost ?? 0));

      if (shippingCost > 0) {
        item_details.push({
          id: 'shipping',
          price: shippingCost,
          quantity: 1,
          name: 'Ongkir Ekspedisi',
        });
      }

      const discount = Math.min(Math.max(0, Number(order.discount ?? 0)), subtotal);

      if (discount > 0) {
        item_details.push({
          id: 'discount',
          price: -discount,
          quantity: 1,
          name: 'Diskon',
        });
      }

      const gross_amount = item_details.reduce(
        (sum: number, item: ItemDetail) => sum + item.price * item.quantity,
        0
      );
      const customer_details: { first_name: string; phone?: string } = {
        first_name: String(order.shipping_name ?? 'Pelanggan'),
      };

      if (order.shipping_phone) {
        customer_details.phone = String(order.shipping_phone);
      }

      const payload = {
        transaction_details: {
          order_id: String(order.id),
          gross_amount,
        },
        item_details,
        customer_details,
        expiry: {
          unit: 'minutes',
          duration: 15,
        },
        callbacks: {
          finish: IS_SANDBOX
            ? 'https://app.sandbox.midtrans.com/snap/v2/finish'
            : 'https://app.midtrans.com/snap/v2/finish',
        },
      };

      const midtransResponse = await fetch(`${MIDTRANS_BASE_URL}/snap/transactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Basic ${btoa(`${MIDTRANS_SERVER_KEY}:`)}`,
        },
        body: JSON.stringify(payload),
      });

      const midtransData = await midtransResponse.json();

      if (!midtransResponse.ok) {
        console.error('Midtrans error', midtransData);
        return Response.json(
          { error: 'Gagal membuat token Midtrans', detail: midtransData },
          { status: 502 }
        );
      }

      const redirect_url = midtransData.redirect_url ?? midtransData.snap_url ?? null;
      const token = midtransData.token ?? null;

      if (!redirect_url && !token) {
        return Response.json(
          { error: 'Midtrans tidak mengembalikan URL pembayaran', detail: midtransData },
          { status: 502 }
        );
      }

      const snapUrlValue =
        redirect_url ??
        `https://app${IS_SANDBOX ? '.sandbox' : ''}.midtrans.com/snap/v2/vtweb/${token}`;
      const { error: updateError } = await ctx.supabaseAdmin
        .from('orders')
        .update({ snap_url: snapUrlValue })
        .eq('id', order_id)
        .eq('user_id', order.user_id);

      if (updateError) {
        console.error('create-snap update error', updateError);
      }

      return Response.json({
        success: true,
        redirect_url: snapUrlValue,
        token,
        order_id: String(order.id),
      });
    } catch (err: any) {
      console.error('create-snap exception', err);
      return Response.json(
        { error: 'Terjadi kesalahan server', detail: String(err?.message ?? err) },
        { status: 500 }
      );
    }
  }),
};
