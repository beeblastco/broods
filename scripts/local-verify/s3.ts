import { createHash, createHmac } from "node:crypto";

import type { VerifyContext } from "./harness.ts";

const REGION = "us-east-1";

/** One SigV4-signed request to the stack's MinIO; `path` is `/bucket/key`, unencoded. */
export async function s3Request(
  store: VerifyContext["s3"],
  method: string,
  path: string,
  options: { query?: string; body?: string } = {},
): Promise<Response> {
  const url = new URL(
    `${store.endpoint}${path.split("/").map(encodeURIComponent).join("/")}${options.query ? `?${options.query}` : ""}`,
  );
  const body = options.body ?? "";
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = now.slice(0, 8);
  const hash = createHash("sha256").update(body).digest("hex");
  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": hash,
    "x-amz-date": now,
  };
  const names = Object.keys(headers).sort();
  const query = [...url.searchParams]
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
    )
    .sort()
    .join("&");
  const canonical = [
    method,
    url.pathname,
    query,
    ...names.map((name) => `${name}:${headers[name]}`),
    "",
    names.join(";"),
    hash,
  ].join("\n");
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = [
    "AWS4-HMAC-SHA256",
    now,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const key = [REGION, "s3", "aws4_request"].reduce<Buffer>(
    (signing, part) => hmac(signing, part),
    hmac(`AWS4${store.secretAccessKey}`, day),
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");

  return await fetch(url, {
    method: method,
    ...(body ? { body: body } : {}),
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${store.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
  });
}

/** Makes a bucket, or keeps the one there is; `public` lets anyone list and read it. */
export async function ensureBucket(
  store: VerifyContext["s3"],
  bucket: string,
  options: { public?: boolean } = {},
): Promise<void> {
  let made = await s3Request(store, "PUT", `/${bucket}`);
  // MinIO says it is ready a moment before it takes requests.
  for (let tries = 0; made.status === 503 && tries < 50; tries++) {
    await Bun.sleep(100);
    made = await s3Request(store, "PUT", `/${bucket}`);
  }
  if (!made.ok && made.status !== 409)
    throw new Error(
      `create bucket ${bucket}: ${made.status} ${await made.text()}`,
    );
  if (!options.public) return;
  const policy = JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { AWS: ["*"] },
        Action: ["s3:GetObject", "s3:ListBucket", "s3:GetBucketLocation"],
        Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
      },
    ],
  });
  const set = await s3Request(store, "PUT", `/${bucket}`, {
    query: "policy=",
    body: policy,
  });
  if (!set.ok) throw new Error(`bucket policy: ${set.status}`);
}

/** The keys under `prefix`, at most 1,000. */
export async function listKeys(
  store: VerifyContext["s3"],
  bucket: string,
  prefix: string,
): Promise<string[]> {
  const listed = await s3Request(store, "GET", `/${bucket}`, {
    query: `list-type=2&prefix=${encodeURIComponent(prefix)}`,
  });
  const xml = await listed.text();

  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) =>
    match[1]!.replaceAll("&amp;", "&"),
  );
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}
