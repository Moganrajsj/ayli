"use server";

import type { ReturnStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getVerifiedAdmin } from "@/lib/admin";
import { revalidateAdmin } from "@/lib/admin-revision";
import type { AdminActionResult } from "@/lib/validation";

async function requireAdmin(): Promise<{ id: string } | null> {
  return getVerifiedAdmin();
}

function notAuthorized(): AdminActionResult {
  return { ok: false, message: "You are not authorized to perform this action." };
}

const RETURN_STATUS_FILTERS = new Set<ReturnStatus>([
  "PENDING",
  "APPROVED",
  "REJECTED",
  "RECEIVED",
  "REFUNDED",
]);

export async function getAdminReturnRequests(statusFilter?: string) {
  const admin = await requireAdmin();
  if (!admin) return [];

  const status =
    statusFilter && RETURN_STATUS_FILTERS.has(statusFilter as ReturnStatus)
      ? (statusFilter as ReturnStatus)
      : undefined;

  try {
    return await prisma.returnRequest.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: "desc" },
      include: {
        user: { select: { id: true, name: true, email: true, phone: true } },
        order: { select: { id: true, orderNumber: true, total: true, paymentStatus: true, paymentId: true } },
        items: { include: { orderItem: true } },
        refunds: true,
      },
    });
  } catch (error) {
    console.error("getAdminReturnRequests error:", error);
    return [];
  }
}

export async function updateReturnStatusAction(
  returnRequestId: string,
  status: "APPROVED" | "REJECTED" | "RECEIVED",
  adminNotes?: string
): Promise<AdminActionResult> {
  const admin = await requireAdmin();
  if (!admin) return notAuthorized();

  const req = await prisma.returnRequest.findUnique({
    where: { id: returnRequestId },
    select: { id: true },
  });

  if (!req) return { ok: false, message: "Return request not found." };

  await prisma.returnRequest.update({
    where: { id: returnRequestId },
    data: {
      status,
      adminNotes: adminNotes?.trim() || null,
    },
  });

  revalidateAdmin();
  return { ok: true, message: `Return request marked as ${status}.` };
}

export async function processReturnRefundAction(
  returnRequestId: string
): Promise<AdminActionResult> {
  const admin = await requireAdmin();
  if (!admin) return notAuthorized();

  const returnReq = await prisma.returnRequest.findUnique({
    where: { id: returnRequestId },
    include: {
      order: { select: { id: true, orderNumber: true, paymentId: true, paymentStatus: true, total: true } },
      items: { include: { orderItem: true } },
    },
  });

  if (!returnReq) return { ok: false, message: "Return request not found." };

  if (returnReq.status === "REFUNDED") {
    return { ok: true, message: "This return has already been refunded." };
  }

  if (returnReq.status !== "RECEIVED") return { ok:false, message:"Receive the returned items before refunding." };
  if (returnReq.order.paymentStatus !== "PAID" || !returnReq.order.paymentId) return {ok:false,message:"Verify payment and arrange a manual refund before proceeding."};
  const refundAmount = Math.min(Number(returnReq.order.total), returnReq.items.reduce((sum,item)=>sum+Number(item.orderItem.price)*item.quantity,0));
  if (refundAmount <= 0) return {ok:false,message:"Invalid refund amount."};
  const refundId = "REF-R-" + returnReq.id.slice(0,30);
  const existing = await prisma.refund.findUnique({where:{razorpayRefundId:refundId}});
  if (existing) return {ok:false,message:"Refund already recorded. Reconcile its status before retrying."};
  try {
    await prisma.refund.create({data:{orderId:returnReq.orderId,returnRequestId:returnReq.id,razorpayRefundId:refundId,amount:refundAmount,status:"PENDING",reason:returnReq.reason}});
  } catch {
    return {ok:false,message:"Could not create refund intent. Check existing refund records."};
  }
  try {
    const {PhonePeProvider} = await import("@/lib/phonepe");
    const result = await new PhonePeProvider().refundPayment(returnReq.order.orderNumber,returnReq.order.paymentId,refundAmount,refundId);
    await prisma.refund.update({where:{razorpayRefundId:refundId},data:{status:result.status === "PAYMENT_SUCCESS" ? "PENDING_VERIFICATION" : result.status}});
  } catch {
    await prisma.refund.update({where:{razorpayRefundId:refundId},data:{status:"REVIEW_REQUIRED"}});
  }
  revalidateAdmin();
  return {ok:true,message:"Refund recorded. Verify settlement with PhonePe before marking refunded."};
}
