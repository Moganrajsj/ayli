import { NextResponse } from "next/server";

// AYLI accepts online payments through PhonePe only.
export async function POST() {
  return NextResponse.json({ ok: false, error: "Gateway retired." }, { status: 410 });
}
