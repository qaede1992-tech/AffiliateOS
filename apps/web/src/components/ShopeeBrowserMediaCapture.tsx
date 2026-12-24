import { useState } from "react";
import type { Product } from "@affiliateos/shared";
import { api } from "../api/client";

interface CaptureManifest {
  version: 1;
  pageUrl: string;
  pageTitle: string;
  capturedAt?: string;
  media: Array<{ kind: "image" | "video"; url: string; index: number }>;
}

const listingIds = (value: string): string | null => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !/(^|\.)shopee\.co\.id$/i.test(url.hostname)) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    const productIndex = parts.indexOf("product");
    if (productIndex >= 0 && /^\d+$/.test(parts[productIndex + 1] ?? "") && /^\d+$/.test(parts[productIndex + 2] ?? "")) {
      return `${parts[productIndex + 1]}:${parts[productIndex + 2]}`;
    }
    const slug = parts.find((part) => /(?:-i|\.i)\.\d+\.\d+/.test(part));
    const ids = slug?.match(/(?:-i|\.i)\.(\d+)\.(\d+)/);
    return ids ? `${ids[1]}:${ids[2]}` : null;
  } catch {
    return null;
  }
};

const isCaptureManifest = (value: unknown): value is CaptureManifest => {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return item.version === 1 && typeof item.pageUrl === "string" &&
    typeof item.pageTitle === "string" && Array.isArray(item.media) &&
    item.media.length > 0 && item.media.length <= 100;
};

export function ShopeeBrowserMediaCapture({ product }: { product: Product }) {
  const [manifest, setManifest] = useState<File | null>(null);
  const [sourcePublisher, setSourcePublisher] = useState("");
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const importCapture = async () => {
    if (!manifest) { setError("Pilih file JSON hasil tangkapan halaman produk terlebih dahulu."); return; }
    if (!sourcePublisher.trim()) { setError("Isi nama penerbit atau pemegang izin yang tercantum pada sumber/bukti."); return; }
    if (manifest.size > 2 * 1024 * 1024) { setError("Ukuran manifest maksimal 2 MiB."); return; }
    setRunning(true); setError(null); setNotice(null);
    try {
      const parsed: unknown = JSON.parse(await manifest.text());
      if (!isCaptureManifest(parsed)) throw new Error("Format manifest tidak valid atau jumlah media di luar batas.");
      const sourceIds = listingIds(product.productUrl);
      const captureIds = listingIds(parsed.pageUrl);
      if (!sourceIds || !captureIds || sourceIds !== captureIds) {
        throw new Error("Halaman yang ditangkap bukan halaman produk yang sama dengan produk AffiliateOS terpilih. Periksa kembali tautan CSV.");
      }
      const unique = new Set<string>();
      const candidates = parsed.media.filter((entry) => {
        if (!entry || (entry.kind !== "image" && entry.kind !== "video") ||
            typeof entry.url !== "string" || !Number.isSafeInteger(entry.index) ||
            entry.index < 0 || entry.index > 100) return false;
        try {
          const url = new URL(entry.url);
          if (url.protocol !== "https:" || url.username || url.password) return false;
          const key = `${entry.kind}:${url.toString()}`;
          if (unique.has(key)) return false;
          unique.add(key);
          return true;
        } catch { return false; }
      });
      if (candidates.length === 0) throw new Error("Tidak ada URL media HTTPS yang valid dalam manifest.");
      let saved = 0;
      const failures: string[] = [];
      for (const candidate of candidates) {
        try {
          await api.registerExternalProductMediaCandidate(product.id, {
            mediaKind: candidate.kind,
            mediaUrl: candidate.url,
            landingPageUrl: parsed.pageUrl,
            title: parsed.pageTitle.trim().slice(0, 500) || product.name,
            sourcePublisher: sourcePublisher.trim(),
            galleryIndex: candidate.index
          });
          saved += 1;
        } catch (requestError) {
          failures.push(requestError instanceof Error ? requestError.message : "gagal mendaftarkan kandidat");
        }
      }
      setNotice(`${saved} kandidat media tercatat untuk ${product.name}; ${failures.length} gagal. Semua kandidat tetap PENDING dan UNVERIFIED, belum diunduh atau dipakai publikasi.${failures.length ? ` Detail: ${failures.slice(0, 3).join(" | ")}` : ""}`);
      if (failures.length === 0) { setManifest(null); const input = document.getElementById("shopee-browser-media-manifest") as HTMLInputElement | null; if (input) input.value = ""; }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Manifest tidak dapat diproses.");
    } finally { setRunning(false); }
  };

  return (
    <section className="shopee-file-summary" aria-labelledby="shopee-browser-capture-title">
      <strong id="shopee-browser-capture-title">Ambil media dari tampilan halaman produk Shopee</strong>
      <small>
        Buka tautan produk di browser biasa, jalankan bookmarklet penangkap media, lalu unggah JSON hasilnya di sini.
        Hanya elemen gambar/video yang sudah dimuat pada tampilan halaman yang dibaca. Tidak ada login otomatis,
        pemanggilan API privat, pengunduhan aset, atau pengubahan status hak.
      </small>
      <p><a href="/shopee-media-capture.html" target="_blank" rel="noreferrer">Petunjuk dan bookmarklet penangkap media</a></p>
      <label htmlFor="shopee-browser-media-publisher">Penerbit atau pemegang izin yang tercantum pada sumber/bukti</label>
      <input id="shopee-browser-media-publisher" type="text" value={sourcePublisher} maxLength={255} disabled={running}
        onChange={(event) => setSourcePublisher(event.currentTarget.value)} placeholder="Masukkan nama pihak yang benar-benar teridentifikasi" />
      <small>Jangan menebak atau otomatis mengisi “Shopee” jika bukan pihak yang tercantum. Metadata ini bukan persetujuan hak; bukti penggunaan tetap harus diperiksa terpisah.</small>
      <label htmlFor="shopee-browser-media-manifest">File JSON hasil tangkapan</label>
      <input id="shopee-browser-media-manifest" type="file" accept=".json,application/json" disabled={running}
        onChange={(event) => setManifest(event.currentTarget.files?.[0] ?? null)} />
      {manifest && <small>{manifest.name}</small>}
      <button type="button" className="secondary-button" onClick={() => void importCapture()} disabled={running || !manifest}>
        {running ? "Mendaftarkan kandidat…" : "Daftarkan kandidat media"}
      </button>
      {error && <p role="alert" className="shopee-import-error">{error}</p>}
      {notice && <p role="status" className="shopee-import-success">{notice}</p>}
    </section>
  );
}
