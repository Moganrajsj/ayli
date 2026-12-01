import { auth } from "@/lib/auth";
import { getVerifiedAdmin } from "@/lib/admin";
import { r2Request } from "@/lib/private-r2";
export const runtime = "nodejs";
export async function GET(request: Request, {params}: {params: Promise<{owner:string;id:string}>}) {
  const {owner,id} = await params;
  const session = await auth();
  if (!session?.user?.id || (session.user.id !== owner && !await getVerifiedAdmin())) return new Response("Unauthorized",{status:403});
  if (!/^[a-zA-Z0-9_-]+$/.test(owner) || !/^[a-f0-9-]{36}$/.test(id)) return new Response("Not found",{status:404});
  const upstream = await r2Request("GET",encodeURIComponent(owner)+"/"+id,undefined,undefined,request.headers.get("range") ?? undefined);
  if (!upstream.ok) return new Response("Video unavailable",{status:upstream.status === 404 ? 404 : 502});
  const headers = new Headers({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
  for (const name of ["content-type","content-length","content-range","accept-ranges"]) {
    const value = upstream.headers.get(name);
    if(value) headers.set(name,value);
  }
  return new Response(upstream.body,{status:upstream.status,headers});
}
