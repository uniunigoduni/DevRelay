import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { StringDecoder } from "node:string_decoder";
import type { DecoderStream } from "iconv-lite";

type IconvLite = typeof import("iconv-lite");

const require = createRequire(import.meta.url);
let cachedIconv: IconvLite | undefined;
let cachedWindowsPipeEncoding: string | undefined;

function getIconv(): IconvLite {
  return (cachedIconv ??= require("iconv-lite") as IconvLite);
}

function isUtf8Encoding(encoding: string): boolean {
  const lower = encoding.toLowerCase();
  return lower === "utf8" || lower === "utf-8" || lower === "cp65001";
}

export function detectWindowsPipeEncoding(): string {
  if (process.platform !== "win32") return "utf8";
  if (cachedWindowsPipeEncoding !== undefined) return cachedWindowsPipeEncoding;
  try {
    const output = execFileSync("chcp.com", [], {
      encoding: "ascii",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const codePage = output.match(/\d+/)?.[0];
    if (codePage) {
      const encoding = codePage === "65001" ? "utf8" : `cp${codePage}`;
      if (isUtf8Encoding(encoding) || getIconv().encodingExists(encoding)) {
        cachedWindowsPipeEncoding = encoding;
        return encoding;
      }
      throw new Error(`Unsupported Windows code page ${codePage}.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unsupported Windows code page")) throw error;
  }
  throw new Error("Could not determine the active Windows code page. Set outputEncoding explicitly.");
}

export function resolveOutputEncoding(requested: string | undefined, fallback: string): string {
  const encoding = requested?.trim() || fallback;
  const resolved = encoding.toLowerCase() === "system" ? detectWindowsPipeEncoding() : encoding;
  if (isUtf8Encoding(resolved)) return resolved;
  if (!getIconv().encodingExists(resolved)) throw new Error(`Unsupported output encoding: ${encoding}`);
  return resolved;
}

export class PipeTextDecoder {
  private readonly utf8Decoder?: StringDecoder;
  private readonly iconvDecoder?: DecoderStream;

  constructor(readonly encoding: string) {
    if (isUtf8Encoding(encoding)) {
      this.utf8Decoder = new StringDecoder("utf8");
    } else {
      const iconv = getIconv();
      if (!iconv.encodingExists(encoding)) throw new Error(`Unsupported output encoding: ${encoding}`);
      this.iconvDecoder = iconv.getDecoder(encoding);
    }
  }

  push(chunk: Buffer): string {
    if (!chunk.length) return "";
    return this.utf8Decoder ? this.utf8Decoder.write(chunk) : this.iconvDecoder!.write(chunk);
  }

  end(): string {
    return this.utf8Decoder ? this.utf8Decoder.end() : (this.iconvDecoder!.end() ?? "");
  }
}
