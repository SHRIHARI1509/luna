import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function resolveBackendBaseUrl(): string {
  const raw =
    process.env.LUNARIS_BACKEND_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    process.env.NEXT_PUBLIC_LUNARIS_API_URL ||
    "http://127.0.0.1:8000";
  return raw.replace(/\/+$/, "");
}

async function proxyRequest(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<Response> {
  const { path } = await context.params;
  const targetPath = path.map((segment) => encodeURIComponent(segment)).join("/");
  const search = req.nextUrl.search || "";
  const targetUrl = `${resolveBackendBaseUrl()}/${targetPath}${search}`;

  const headers = new Headers();
  const forwardHeaderNames = [
    "accept",
    "content-type",
    "range",
    "x-correlation-id",
    "authorization",
  ];
  for (const name of forwardHeaderNames) {
    const val = req.headers.get(name);
    if (val) {
      headers.set(name, val);
    }
  }

  const serverToken = (process.env.LUNARIS_API_TOKEN || "").trim();
  if (serverToken && !headers.has("authorization")) {
    headers.set("Authorization", `Bearer ${serverToken}`);
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? await req.arrayBuffer() : undefined;

  const upstream = await fetch(targetUrl, {
    method,
    headers,
    body,
    redirect: "manual",
  });

  const respHeaders = new Headers();
  const copyRespHeaders = [
    "content-type",
    "content-length",
    "content-disposition",
    "content-range",
    "accept-ranges",
    "cache-control",
    "x-correlation-id",
    "x-lunaris-sha256",
  ];
  for (const name of copyRespHeaders) {
    const val = upstream.headers.get(name);
    if (val) {
      respHeaders.set(name, val);
    }
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
export const HEAD = proxyRequest;
