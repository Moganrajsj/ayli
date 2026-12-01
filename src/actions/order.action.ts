"use server";

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { revalidateAdmin } from "@/lib/admin-revision";
import { paymentProvider } from "@/lib/payment";
import { FREE_SHIPPING_THRESHOLD, STANDARD_SHIPPING_FEE, getServerCart } from "@/lib/cart";
import { addressSchema, formatFieldErrors } from "@/lib/validation";
import {
  type OrderActionResult,
  type ShippingMethod,
  type PaymentMethodChoice,
  COD_FEE,
} from "@/lib/checkout";
import { sendOrderConfirmationEmails, type OrderEmailData } from "@/lib/email";

async function requireUser(): Promise<{ id: string } | null> {
  const session = await auth();
  return session?.user?.id ? { id: session.user.id } : null;
}

function nextOrderNumber(): string {
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(
    d.getUTCDate(),
  ).padStart(2, "0")}`;
  const rand = randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase();
  return `AYLI-${ymd}-${rand}`;
}

function computedShipping(method: ShippingMethod, sellingTotal: number): number {
  if (sellingTotal >= FREE_SHIPPING_THRESHOLD || method === "free") {
    return 0;
  }
  return STANDARD_SHIPPING_FEE;
}

async function lockVariant(tx: Prisma.TransactionClient, variantId: string) {
  await tx.$queryRaw`SELECT id FROM Inventory WHERE variantId = ${variantId} FOR UPDATE`;
}

// Read available (unreserved) stock inside a locked transaction for a variant.
async function availableInTx(
  tx: Prisma.TransactionClient,
  variantId: string,
): Promise<number> {
  const inv = await tx.inventory.findUnique({
    where: { variantId },
    select: { stockQuantity: true, reservedQuantity: true },
  });
  return Math.max(0, (inv?.stockQuantity ?? 0) - (inv?.reservedQuantity ?? 0));
}

/* ───────── inline address creation (no redirect) ───────── */

export async function createCheckoutAddress(
  formData: FormData,
): Promise<OrderActionResult> {
  const user = await requireUser();
  if (!user) return { ok: false, message: "Please sign in to continue." };

  const parsed = addressSchema.safeParse({
    id: formData.get("id"),
    name: formData.get("name"),
    phone: formData.get("phone"),
    line1: formData.get("line1"),
    line2: formData.get("line2"),
    city: formData.get("city"),
    state: formData.get("state"),
    pincode: formData.get("pincode"),
    country: formData.get("country"),
    isDefault: formData.get("isDefault"),
  });

  if (!parsed.success) {
    return {
      ok: false,
      message: "Please fix the errors below.",
      fieldErrors: formatFieldErrors(parsed.error.issues),
    };
  }

  const { isDefault, ...data } = parsed.data;

  try {
    const address = await prisma.$transaction(async (tx) => {
      const count = await tx.address.count({ where: { userId: user.id } });
      if (isDefault || count === 0) {
        await tx.address.updateMany({
          where: { userId: user.id, isDefault: true },
          data: { isDefault: false },
        });
      }
      return tx.address.create({
        data: { ...data, userId: user.id, isDefault: isDefault || count === 0 },
      });
    });

    return {
      ok: true,
      address: {
        id: address.id,
        name: address.name,
        phone: address.phone,
        line1: address.line1,
        line2: address.line2 ?? "",
        city: address.city,
        state: address.state,
        pincode: address.pincode,
        country: address.country,
        isDefault: address.isDefault,
      },
    };
  } catch (error) {
    console.error("Failed to save delivery address:", error);
    return {
      ok: false,
      message: "Could not save address. Please try again.",
    };
  }
}

/* ───────── place order ───────── */

export async function placeOrder(
  addressId: string,
  method: ShippingMethod,
  paymentChoice: PaymentMethodChoice = "upi",
): Promise<OrderActionResult> {
  const user = await requireUser();
  if (!user) return { ok: false, message: "Please sign in to continue." };

  if (method !== "standard" && method !== "free" && method !== "express") {
    return { ok: false, message: "Invalid shipping method." };
  }

  if (paymentChoice !== "upi" && paymentChoice !== "card" && paymentChoice !== "cod") {
    return { ok: false, message: "Invalid payment method." };
  }

  const address = await prisma.address.findFirst({
    where: { id: addressId, userId: user.id },
    select: { id: true },
  });
  if (!address) return { ok: false, message: "Please choose a delivery address." };

  const { lines } = await getServerCart(user.id);

  const sellable = lines.filter((l) => l.availableNow && l.quantity > 0);
  if (sellable.length === 0) {
    return { ok: false, message: "Your bag is empty or only has out-of-stock items." };
  }

  const sellingTotal = sellable.reduce((sum, l) => sum + l.lineSelling, 0);
  const mrpTotal = sellable.reduce((sum, l) => sum + l.lineMrp, 0);
  const codFee = paymentChoice === "cod" ? COD_FEE : 0;
  const shipping = computedShipping(method, sellingTotal) + codFee;
  const total = sellingTotal + shipping;
  const orderNumber = nextOrderNumber();

  // ── Cash on Delivery (COD) flow ───────────────────────────────────────────
  if (paymentChoice === "cod") {
    try {
      const createdOrder = await prisma.$transaction(async (tx) => {
        for (const line of sellable) {
          await lockVariant(tx, line.variantId);
          const available = await availableInTx(tx, line.variantId);
          if (available < line.quantity) {
            throw new Error("OOS");
          }
        }

        const created = await tx.order.create({
          data: {
            orderNumber,
            userId: user.id,
            addressId,
            subtotal: sellingTotal,
            discount: Math.max(0, mrpTotal - sellingTotal),
            tax: 0,
            shipping,
            total,
            status: "CONFIRMED",
            paymentStatus: "PENDING",
            paymentMethod: "COD",
            shippingMethod: method === "free" ? "FREE" : "STANDARD",
            items: {
              create: sellable.map((line) => ({
                productId: line.productId,
                variantId: line.variantId,
                name: line.name,
                image: line.image,
                colour: line.colour,
                size: line.size,
                quantity: line.quantity,
                price: line.unitSelling,
                total: line.lineSelling,
              })),
            },
          },
          select: { id: true, orderNumber: true },
        });

        // Deduct inventory directly for confirmed COD order
        for (const line of sellable) {
          await tx.inventory.update({
            where: { variantId: line.variantId },
            data: {
              stockQuantity: { decrement: line.quantity },
            },
          });
        }

        // Clear user cart
        const cart = await tx.cart.findUnique({
          where: { userId: user.id },
          select: { id: true },
        });
        if (cart) {
          await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
        }

        return created;
      });

      // Send order confirmation emails (fire-and-forget)
      void fetchAndSendOrderEmails(createdOrder.id);

      revalidateAdmin();
      return {
        ok: true,
        orderId: createdOrder.id,
        orderNumber: createdOrder.orderNumber,
        gateway: "cod",
      };
    } catch (err: unknown) {
      if (err instanceof Error && err.message === "OOS") {
        return {
          ok: false,
          message: "One or more items in your cart went out of stock. Please review your bag.",
        };
      }
      console.error("COD order creation error:", err);
      return {
        ok: false,
        message: "Could not place COD order. Please try again.",
      };
    }
  }

  // ── Online payment flow (PhonePe / Mock) ───────────────────────────────────
  const gateway = paymentProvider.gateway;
  const paymentMethodLabel = paymentChoice === "card" ? "CARD" : "UPI";

  let order: { id: string };
  try {
    order = await prisma.$transaction(async (tx) => {
      for (const line of sellable) {
        await lockVariant(tx, line.variantId);
        const available = await availableInTx(tx, line.variantId);
        if (available < line.quantity) {
          throw new Error("OOS");
        }
      }

      const created = await tx.order.create({
        data: {
          orderNumber,
          userId: user.id,
          addressId,
          subtotal: sellingTotal,
          discount: Math.max(0, mrpTotal - sellingTotal),
          tax: 0,
          shipping,
          total,
          status: "PENDING",
          paymentStatus: "PENDING",
          paymentMethod: paymentMethodLabel,
          shippingMethod: method === "free" ? "FREE" : "STANDARD",
          items: {
            create: sellable.map((line) => ({
              productId: line.productId,
              variantId: line.variantId,
              name: line.name,
              image: line.image,
              colour: line.colour,
              size: line.size,
              quantity: line.quantity,
              price: line.unitSelling,
              total: line.lineSelling,
            })),
          },
        },
        select: { id: true },
      });

      for (const line of sellable) {
        await tx.inventory.update({
          where: { variantId: line.variantId },
          data: { reservedQuantity: { increment: line.quantity } },
        });
      }

      return { id: created.id };
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "OOS") {
      return {
        ok: false,
        message: "One or more items in your cart went out of stock. Please review your bag.",
      };
    }
    console.error("Order creation transaction error:", err);
    return {
      ok: false,
      message: "Could not create order. Please try again.",
    };
  }

  let payment;
  try {
    payment = await paymentProvider.createOrder({
      amount: total,
      currency: "INR",
      receipt: orderNumber,
    });
  } catch (err) {
    console.error("Payment initialization error:", err);
    await markOrderFailed(order.id);
    return {
      ok: false,
      message: "Payment could not be initialized. Please try again.",
    };
  }

  await prisma.order.update({
    where: { id: order.id },
    data: { paymentOrderId: payment.id },
  });

  revalidateAdmin();
  return {
    ok: true,
    orderId: order.id,
    orderNumber,
    payment,
    gateway,
    publicKey: paymentProvider.publicKey(),
    // PhonePe returns the hosted payment page URL inside the payment object.
    redirectUrl: (payment as { redirectUrl?: string }).redirectUrl,
  };
}

/* ───────── confirm payment ───────── */

/**
 * verifyAndConfirmOrder accepts two call shapes:
 *
 * 1. Razorpay / client-side (legacy): { orderId, paymentId, signature }
 *    Called directly from the checkout popup handler.
 *
 * 2. PhonePe / redirect callback: { txnId }
 *    Called from /checkout/callback?txnId=... after PhonePe redirects back.
 *    Looks up the order by paymentOrderId (= merchantTransactionId = orderNumber)
 *    and verifies via PhonePe's status API.
 */
export async function verifyAndConfirmOrder(
  input:
    | { orderId: string; paymentId: string; signature: string }
    | { txnId: string }
): Promise<OrderActionResult> {
  const user = await requireUser();
  if (!user) return { ok: false, message: "Please sign in to continue." };

  // Resolve the order regardless of which call shape was used.
  let order: {
    id: string;
    orderNumber: string;
    status: string;
    paymentOrderId: string | null;
    total: Prisma.Decimal;
    items: { variantId: string; quantity: number }[];
  } | null;

  if ("txnId" in input) {
    // PhonePe callback path: find order by merchantTransactionId.
    order = await prisma.order.findFirst({
      where: { paymentOrderId: input.txnId, userId: user.id },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentOrderId: true,
        total: true,
        items: { select: { variantId: true, quantity: true } },
      },
    });
  } else {
    order = await prisma.order.findFirst({
      where: { id: input.orderId, userId: user.id },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentOrderId: true,
        total: true,
        items: { select: { variantId: true, quantity: true } },
      },
    });
  }

  if (!order) return { ok: false, message: "Order not found." };

  if (order.status === "CONFIRMED") {
    return { ok: true, orderNumber: order.orderNumber };
  }

  if (order.status !== "PENDING") {
    return { ok: false, message: "This order is no longer pending." };
  }

  // Verify the payment with the gateway.
  let signatureValid = false;
  if ("txnId" in input) {
    // PhonePe: call status API using merchantTransactionId as orderId.
    signatureValid =
      order.paymentOrderId != null &&
      (await paymentProvider.verifyPayment({
        orderId: order.paymentOrderId,
        expectedAmount: Number(order.total),
        paymentId: "",   // not used by PhonePeProvider.verifyPayment
        signature: "",   // not used by PhonePeProvider.verifyPayment
      }));
  } else {
    signatureValid =
      order.paymentOrderId != null &&
      (await paymentProvider.verifyPayment({
        orderId: order.paymentOrderId,
        expectedAmount: Number(order.total),
        paymentId: input.paymentId,
        signature: input.signature,
      }));
  }

  // Determine the paymentId to store — PhonePe sends it via webhook but not
  // the redirect; store the txnId/orderId as a fallback so the row is populated.
  const resolvedPaymentId =
    "txnId" in input ? (order.paymentOrderId ?? input.txnId) : input.paymentId;

  if (!signatureValid) {
    return { ok: false, message: "Payment is not confirmed yet. Check your order status before retrying." };
  }

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({ where: { id: order!.id, status: "PENDING" }, data: { status: "CONFIRMED", paymentStatus: "PAID", paymentId: resolvedPaymentId } });
      if (claimed.count !== 1) throw new Error("ORDER_STATE_CHANGED");
      for (const item of order!.items) {
        await lockVariant(tx, item.variantId);
        const inv = await tx.inventory.findUnique({ where: { variantId: item.variantId }, select: { stockQuantity: true, reservedQuantity: true } });
        if (!inv || inv.stockQuantity < item.quantity || inv.reservedQuantity < item.quantity) {
          throw new Error("OOS");
        }
      }

      for (const item of order!.items) {
        await tx.inventory.update({
          where: { variantId: item.variantId },
          data: {
            stockQuantity: { decrement: item.quantity },
            reservedQuantity: { decrement: item.quantity },
          },
        });
      }

      const cart = await tx.cart.findUnique({
        where: { userId: user.id },
        select: { id: true },
      });
      if (cart) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      }

      await tx.order.update({
        where: { id: order!.id },
        data: {
          status: "CONFIRMED",
          paymentStatus: "PAID",
          paymentId: resolvedPaymentId,
        },
      });
    });
  } catch {
    const latest = await prisma.order.findUnique({ where: { id: order.id }, select: { status: true, paymentStatus: true } });
    if (latest?.paymentStatus === "PAID") return { ok: true, orderNumber: order.orderNumber };
    return { ok: false, message: "Payment reconciliation required. Please contact support before retrying." };
  }

  // Send order confirmation emails (fire-and-forget)
  void fetchAndSendOrderEmails(order.id);

  revalidateAdmin();
  return { ok: true, orderNumber: order.orderNumber };
}

/* ───────── email helper ───────── */

async function fetchAndSendOrderEmails(orderId: string): Promise<void> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        user: { select: { name: true, email: true } },
        address: true,
        items: true,
      },
    });
    if (!order) return;

    const emailData: OrderEmailData = {
      orderNumber: order.orderNumber,
      customerName: order.user.name ?? "Valued Customer",
      customerEmail: order.user.email,
      items: order.items.map((item) => ({
        name: item.name,
        colour: item.colour,
        size: item.size,
        quantity: item.quantity,
        price: Number(item.price),
        total: Number(item.total),
        image: item.image,
      })),
      subtotal: Number(order.subtotal),
      discount: Number(order.discount),
      shipping: Number(order.shipping),
      total: Number(order.total),
      paymentMethod: order.paymentMethod ?? "Online",
      shippingMethod: order.shippingMethod === "FREE" ? "Free Shipping" : "Standard Shipping",
      address: {
        name: order.address.name,
        phone: order.address.phone,
        line1: order.address.line1,
        line2: order.address.line2,
        city: order.address.city,
        state: order.address.state,
        pincode: order.address.pincode,
        country: order.address.country,
      },
    };

    await sendOrderConfirmationEmails(emailData);
  } catch (err) {
    console.error("[email] fetchAndSendOrderEmails error:", err);
  }
}

/* ───────── cancel / release ───────── */
// Frees reserved inventory and marks the order CANCELLED / payment FAILED.
async function markOrderFailed(orderId: string) {
  const items = await prisma.orderItem.findMany({
    where: { orderId },
    select: { variantId: true, quantity: true },
  });
  if (items.length === 0) {
    await prisma.order.update({
      where: { id: orderId },
      data: { status: "CANCELLED", paymentStatus: "FAILED" },
    });
    revalidateAdmin();
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const item of items) {
      await lockVariant(tx, item.variantId);
      const inv = await tx.inventory.findUnique({
        where: { variantId: item.variantId },
        select: { reservedQuantity: true },
      });
      const reserved = Math.max(0, (inv?.reservedQuantity ?? 0) - item.quantity);
      await tx.inventory.update({
        where: { variantId: item.variantId },
        data: { reservedQuantity: reserved },
      });
    }
    await tx.order.update({
      where: { id: orderId },
      data: { status: "CANCELLED", paymentStatus: "FAILED" },
    });
  });
  revalidateAdmin();
}

export async function cancelOrder(orderId: string): Promise<OrderActionResult> {
  const user = await requireUser();
  if (!user) return { ok: false, message: "Please sign in to continue." };

  const order = await prisma.order.findFirst({
    where: { id: orderId, userId: user.id },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      paymentStatus: true,
      paymentId: true,
      total: true,
      items: { select: { variantId: true, quantity: true } },
    },
  });

  if (!order) return { ok: false, message: "Order not found." };

  if (order.status === "PENDING") {
    await markOrderFailed(order.id);
    return { ok: true, message: "Order cancelled." };
  }

  if (order.status === "CONFIRMED") {
    const paid = order.paymentStatus === "PAID";
    const refundId = "REF-C-" + order.id.slice(0,30);
    const claimed = await prisma.$transaction(async (tx) => {
      const result = await tx.order.updateMany({
        where: { id: order.id, status: "CONFIRMED", paymentStatus: order.paymentStatus },
        data: { status: "CANCELLED", paymentStatus: paid ? "PAID" : "FAILED" },
      });
      if (!result.count) return false;
      for (const item of order.items) {
        await lockVariant(tx, item.variantId);
        await tx.inventory.update({ where: { variantId: item.variantId }, data: { stockQuantity: { increment: item.quantity } } });
      }
      if (paid) await tx.refund.create({ data: { orderId: order.id, razorpayRefundId: refundId, amount: order.total, status: "PENDING", reason: "Customer order cancellation" } });
      return true;
    });
    if (!claimed) return { ok: false, message: "Order status changed. Refresh and try again." };
    if (paid && order.paymentId) {
      try {
        const { PhonePeProvider } = await import("@/lib/phonepe");
        const refund = await new PhonePeProvider().refundPayment(order.orderNumber, order.paymentId, Number(order.total), refundId);
        await prisma.refund.update({ where: { razorpayRefundId: refundId }, data: { status: refund.status === "PAYMENT_SUCCESS" ? "PENDING_VERIFICATION" : refund.status } });
      } catch (err) {
        console.error("Refund requires reconciliation:", err);
        await prisma.refund.update({ where: { razorpayRefundId: refundId }, data: { status: "REVIEW_REQUIRED" } });
      }
    }
    revalidateAdmin();
    return { ok: true, message: paid ? "Order cancelled. Refund pending verification." : "Order cancelled." };
  }

  return { ok: false, message: "Orders in PACKED, SHIPPED or DELIVERED status cannot be cancelled directly." };
}