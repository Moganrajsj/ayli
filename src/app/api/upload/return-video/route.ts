import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { randomUUID } from "node:crypto";
import { r2Request } from "@/lib/private-r2";

export const runtime = "nodejs";
const allowed = new Set(["video/mp4","video/webm","video/quicktime"]);

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ok:false,error:"Sign in required."},{status:401});
  if (Number(request.headers.get("content-length") || 0) > 52 * 1024 * 1024) return NextResponse.json({ok:false,error:"Upload too large."},{status:413});
  try {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File) || !allowed.has(file.type) || file.size < 1 || file.size > 50 * 1024 * 1024) return NextResponse.json({ok:false,error:"Upload a supported video up to 50 MB."},{status:400});
    const key = encodeURIComponent(session.user.id) + "/" + randomUUID();
    const response = await r2Request("PUT",key,await file.arrayBuffer(),file.type);
    if (!response.ok) throw new Error("Storage rejected upload");
    return NextResponse.json({ok:true,url:"/api/return-video/"+key,size:file.size});
  } catch {
    return NextResponse.json({ok:false,error:"Video upload failed."},{status:500});
  }
}
