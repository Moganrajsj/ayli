import { createHash, createHmac } from "node:crypto";

export async function r2Request(method: "GET" | "PUT" | "HEAD", key: string, body?: ArrayBuffer, contentType?: string, range?: string) {
  const account = process.env.R2_ACCOUNT_ID;
  const bucket = process.env.R2_BUCKET_NAME;
  const access = process.env.R2_ACCESS_KEY_ID;
  const secret = process.env.R2_SECRET_ACCESS_KEY;
  if (!account || !bucket || !access || !secret) throw new Error("Private R2 storage is not configured.");
  const host = account + ".r2.cloudflarestorage.com";
  const uri = "/" + encodeURIComponent(bucket) + "/" + key.split("/").map(encodeURIComponent).join("/");
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g,"");
  const day = date.slice(0,8);
  const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const hmac = (key: string | Buffer, data: string) => createHmac("sha256",key).update(data).digest();
  const payload = hash(body ? Buffer.from(body) : "");
  const headers: Record<string,string> = {host,"x-amz-date":date,"x-amz-content-sha256":payload};
  if (contentType) headers["content-type"] = contentType;
  if (range) headers.range = range;
  const names = Object.keys(headers).sort();
  const signed = names.join(";");
  const canonical = [method,uri,"",names.map(n=>n+":"+headers[n]+"\n").join(""),signed,payload].join("\n");
  const scope = day+"/auto/s3/aws4_request";
  const signature = createHmac("sha256",hmac(hmac(hmac(hmac("AWS4"+secret,day),"auto"),"s3"),"aws4_request")).update("AWS4-HMAC-SHA256\n"+date+"\n"+scope+"\n"+hash(canonical)).digest("hex");
  headers.authorization = "AWS4-HMAC-SHA256 Credential="+access+"/"+scope+", SignedHeaders="+signed+", Signature="+signature;
  return fetch("https://"+host+uri,{method,headers,body,cache:"no-store"});
}
