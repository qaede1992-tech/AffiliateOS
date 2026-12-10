import { useEffect, useRef, useState } from "react";
import type { Product } from "@affiliateos/shared";
import { api } from "../api/client";
import { ProductMediaBatchIntake } from "./ProductMediaBatchIntake";
import { ShopeeBrowserMediaCapture } from "./ShopeeBrowserMediaCapture";

export function ProductMediaIntakePanel() {
  const [panelVisible, setPanelVisible] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [search, setSearch] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [brand, setBrand] = useState("");
  const [model, setModel] = useState("");
  const [sku, setSku] = useState("");
  const [variant, setVariant] = useState("");
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [rightsConfirmed, setRightsConfirmed] = useState(false);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [sourcePublisher, setSourcePublisher] = useState("");
  const [sourceLandingPageUrl, setSourceLandingPageUrl] = useState("");
  const [sourceLicense, setSourceLicense] = useState("");
  const [sourceLicenseUrl, setSourceLicenseUrl] = useState("");
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadProducts = async (query = search, cursor?: string) => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.productsPage({ limit: 25, query, ...(cursor ? { cursor } : {}) });
      setProducts((current) => cursor ? [...current, ...response.data] : response.data);
      setNextCursor(response.nextCursor);
      setHasMore(response.hasMore);
      setSelectedId((current) => current && (cursor ? [...products, ...response.data] : response.data).some((product) => product.id === current)
        ? current
        : response.data.find((product) => !product.imageUrl || !product.videoUrl)?.id ?? response.data[0]?.id ?? "");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Daftar produk tidak dapat dimuat.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") { setPanelVisible(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setPanelVisible(true);
    }, { rootMargin: "160px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!panelVisible) return;
    const timer = window.setTimeout(() => { void loadProducts(search); }, 250);
    return () => window.clearTimeout(timer);
  }, [search, panelVisible]);

  const selectedProduct = products.find((product) => product.id === selectedId);
  const missingMediaCount = products.filter((product) => !product.imageUrl && !product.videoUrl).length;

  useEffect(() => {
    setImageUrl(selectedProduct?.imageUrl ?? "");
    setVideoUrl(selectedProduct?.videoUrl ?? "");
    setBrand(selectedProduct?.discoverySignals?.productIdentity?.brand ?? "");
    setModel(selectedProduct?.discoverySignals?.productIdentity?.model ?? "");
    setSku(selectedProduct?.discoverySignals?.productIdentity?.sku ?? "");
    setVariant(selectedProduct?.discoverySignals?.productIdentity?.variant ?? "");
    setRightsConfirmed(false);
    setImageFile(null);
    setVideoFile(null);
    setSourcePublisher("");
    setSourceLandingPageUrl("");
    setSourceLicense("");
    setSourceLicenseUrl("");
    setNotice(null);
  }, [selectedId]);

  const uploadSelectedFiles = async () => {
    if (!selectedProduct || (!imageFile && !videoFile)) {
      setError("Pilih file gambar atau video yang akan diunggah.");
      return;
    }
    if (!rightsConfirmed) { setError("Konfirmasikan terlebih dahulu bahwa Anda memiliki hak atau izin menggunakan seluruh file yang diunggah."); return; }
    if (!sourcePublisher.trim()) { setError("Nama pemilik atau penerbit media wajib diisi. Gunakan identitas pihak yang benar-benar memberikan file/izin; jangan gunakan nama marketplace atau program afiliasi sebagai pengganti pemilik."); return; }
    const provenance = {
      ...(sourcePublisher.trim() ? { sourcePublisher: sourcePublisher.trim() } : {}),
      ...(sourceLandingPageUrl.trim() ? { sourceLandingPageUrl: sourceLandingPageUrl.trim() } : {}),
      ...(sourceLicense.trim() ? { sourceLicense: sourceLicense.trim() } : {}),
      ...(sourceLicenseUrl.trim() ? { sourceLicenseUrl: sourceLicenseUrl.trim() } : {})
    };
    for (const [label, value] of [["halaman sumber", sourceLandingPageUrl.trim()], ["URL lisensi", sourceLicenseUrl.trim()]] as const) {
      if (!value) continue;
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error();
      } catch {
        setError(`URL ${label} harus HTTPS dan tidak boleh memuat kredensial.`);
        return;
      }
    }
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const uploaded: string[] = [];
      if (imageFile) {
        await api.uploadProductMedia(selectedProduct.id, "image", imageFile, provenance);
        uploaded.push("gambar");
      }
      if (videoFile) {
        await api.uploadProductMedia(selectedProduct.id, "video", videoFile, provenance);
        uploaded.push("video");
      }
      setImageFile(null);
      setVideoFile(null);
      setRightsConfirmed(false);
      setNotice(`File ${uploaded.join(" dan ")} berhasil diunggah. Metadata asal media dicatat bila diisi; status hak tetap UNVERIFIED dan wajib diverifikasi admin dengan bukti sebelum publikasi.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "File media gagal diunggah.");
    } finally {
      setUploading(false);
    }
  };

  const saveIdentity = async () => {
    if (!selectedProduct) return;
    if (![brand, model, sku, variant].some((value) => value.trim())) {
      setError("Isi setidaknya satu identitas produk: merek, model, SKU, atau varian.");
      return;
    }
    setSavingIdentity(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.updateProductIdentity(selectedProduct.id, {
        brand: brand.trim() || null,
        model: model.trim() || null,
        sku: sku.trim() || null,
        variant: variant.trim() || null
      });
      setProducts((current) => current.map((product) => product.id === updated.id ? updated : product));
      setNotice("Identitas produk tersimpan. Pencarian media berikutnya akan menggunakan identitas terbaru; media dan status hak yang sudah ada tidak diubah.");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Identitas produk gagal disimpan.");
    } finally {
      setSavingIdentity(false);
    }
  };

  const saveMedia = async () => {
    if (!selectedProduct) return;
    const image = imageUrl.trim();
    const video = videoUrl.trim();
    if (!image && !video) {
      setError("Masukkan setidaknya satu URL gambar atau video langsung.");
      return;
    }
    for (const [label, value] of [["Gambar", image], ["Video", video]] as const) {
      if (!value) continue;
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error();
      } catch {
        setError(`URL ${label.toLowerCase()} harus berupa tautan HTTPS langsung tanpa kredensial.`);
        return;
      }
    }
    if (!rightsConfirmed) {
      setError("Konfirmasikan terlebih dahulu bahwa Anda berhak menggunakan seluruh media yang dimasukkan.");
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.updateProductMedia(selectedProduct.id, {
        ...(image ? { imageUrl: image } : {}),
        ...(video ? { videoUrl: video } : {})
      });
      setProducts((current) => current.map((product) => product.id === updated.id ? updated : product));
      setImageUrl(updated.imageUrl ?? "");
      setVideoUrl(updated.videoUrl ?? "");
      setRightsConfirmed(false);
      setNotice("URL media tersimpan. Media akan divalidasi dan di-ingest ketika produk lolos seleksi awal autonomous.");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "URL media gagal disimpan.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <article className="panel shopee-import-panel" id="product-media-intake" ref={panelRef}>
      <div className="panel-heading">
        <div><p className="eyebrow">Kelengkapan katalog</p><h3>Media Produk</h3></div>
        <span className="badge">{missingMediaCount} tanpa media di halaman</span>
      </div>
      <p>Tambahkan URL HTTPS langsung ke gambar atau video produk dari sumber yang mengizinkan penggunaan promosi. Masukkan URL file media, bukan URL halaman produk Shopee atau tautan affiliate.</p>
      {loading ? <p className="empty">Memuat katalog produk…</p> : products.length === 0 ? <p className="empty">Belum ada produk. Impor penawaran affiliate terlebih dahulu.</p> : (
        <div className="affiliate-form">
          <label htmlFor="product-media-search">Cari produk</label>
          <input id="product-media-search" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nama atau ID produk" />
          <label htmlFor="product-media-product">Pilih produk</label>
          <select id="product-media-product" value={selectedId} onChange={(event) => setSelectedId(event.target.value)}>
            {products.map((product) => <option key={product.id} value={product.id}>{product.name} · {product.imageUrl || product.videoUrl ? "media tersedia" : "tanpa media"}</option>)}
          </select>
          {hasMore && <button type="button" className="secondary-button" onClick={() => nextCursor && void loadProducts(search, nextCursor)} disabled={loading}>Muat 25 produk berikutnya</button>}
          {selectedProduct && <>
            <div className="shopee-file-summary">
              <strong>{selectedProduct.name}</strong>
              <small>ID produk: {selectedProduct.externalProductId} · <a href={selectedProduct.productUrl} target="_blank" rel="noreferrer">Buka halaman produk</a></small>
            </div>
            <div className="shopee-file-summary">
              <strong>Identitas produk untuk pencarian media</strong>
              <small>Isi berdasarkan informasi produk yang benar-benar diketahui. Jangan menebak merek, model, SKU, atau varian.</small>
            </div>
            <label htmlFor="product-identity-brand">Merek</label>
            <input id="product-identity-brand" type="text" maxLength={120} value={brand} onChange={(event) => setBrand(event.target.value)} placeholder="Merek produk" />
            <label htmlFor="product-identity-model">Model</label>
            <input id="product-identity-model" type="text" maxLength={120} value={model} onChange={(event) => setModel(event.target.value)} placeholder="Model / nomor seri" />
            <label htmlFor="product-identity-sku">SKU</label>
            <input id="product-identity-sku" type="text" maxLength={120} value={sku} onChange={(event) => setSku(event.target.value)} placeholder="SKU produk" />
            <label htmlFor="product-identity-variant">Varian</label>
            <input id="product-identity-variant" type="text" maxLength={120} value={variant} onChange={(event) => setVariant(event.target.value)} placeholder="Warna, ukuran, kapasitas, dan sebagainya" />
            <button type="button" className="secondary-button" onClick={() => void saveIdentity()} disabled={savingIdentity || ![brand, model, sku, variant].some((value) => value.trim())}>{savingIdentity ? "Menyimpan identitas…" : "Simpan identitas produk"}</button>
            <div className="shopee-file-summary">
              <strong>Unggah file media langsung</strong>
              <small>Gambar: JPEG, PNG, WebP (maks. 10 MiB). Video: MP4 (maks. 45 MiB).</small>
            </div>
            <label htmlFor="product-media-image-file">File gambar produk</label>
            <input id="product-media-image-file" type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => { const file = event.target.files?.[0] ?? null; if (file && file.size > 10 * 1024 * 1024) { setImageFile(null); setError("Ukuran gambar melebihi batas 10 MiB."); event.currentTarget.value = ""; return; } setImageFile(file); setError(null); }} />
            <label htmlFor="product-media-video-file">File video produk</label>
            <input id="product-media-video-file" type="file" accept="video/mp4,.mp4" onChange={(event) => { const file = event.target.files?.[0] ?? null; if (file && file.size > 45 * 1024 * 1024) { setVideoFile(null); setError("Ukuran video melebihi batas 45 MiB."); event.currentTarget.value = ""; return; } setVideoFile(file); setError(null); }} />
            <label htmlFor="product-media-source-publisher">Pemilik / penerbit media (wajib)</label>
            <input id="product-media-source-publisher" type="text" maxLength={200} value={sourcePublisher} onChange={(event) => setSourcePublisher(event.target.value)} placeholder="Nama pemilik, penjual, atau kreator yang memberikan media" />
            <label htmlFor="product-media-source-page">Halaman sumber asli (HTTPS, opsional)</label>
            <input id="product-media-source-page" type="url" inputMode="url" value={sourceLandingPageUrl} onChange={(event) => setSourceLandingPageUrl(event.target.value)} placeholder="https://..." />
            <label htmlFor="product-media-source-license">Nama lisensi / dasar izin (opsional)</label>
            <input id="product-media-source-license" type="text" maxLength={200} value={sourceLicense} onChange={(event) => setSourceLicense(event.target.value)} placeholder="Lisensi atau izin tertulis penjual" />
            <label htmlFor="product-media-source-license-url">URL bukti lisensi (HTTPS, opsional)</label>
            <input id="product-media-source-license-url" type="url" inputMode="url" value={sourceLicenseUrl} onChange={(event) => setSourceLicenseUrl(event.target.value)} placeholder="https://..." />
            <p className="shopee-import-note">Metadata ini hanya mencatat asal-usul yang Anda berikan; bukan bukti otomatis atas izin. Status hak tetap UNVERIFIED sampai admin memeriksa bukti asli.</p>
            <label className="media-rights-confirmation">
              <input type="checkbox" checked={rightsConfirmed} onChange={(event) => setRightsConfirmed(event.target.checked)} disabled={uploading} />
              Saya memiliki hak atau izin yang sah untuk menggunakan setiap file yang dipilih dalam konten promosi affiliate. Akses akun afiliasi atau izin membagikan tautan produk bukan izin memakai foto/video milik penjual.
            </label>
            <button type="button" onClick={() => void uploadSelectedFiles()} disabled={uploading || (!imageFile && !videoFile) || !sourcePublisher.trim() || !rightsConfirmed}>{uploading ? "Mengunggah file…" : "Unggah file media"}</button>
            <ShopeeBrowserMediaCapture product={selectedProduct} />
            <ProductMediaBatchIntake products={products} />
            <p className="shopee-import-note">Upload menyimpan aset dengan status hak UNVERIFIED. Upload tidak membuktikan kepemilikan atau lisensi dan tidak membuat aset otomatis siap publikasi. Admin harus memeriksa bukti hak pada panel Verifikasi Hak Media.</p>
            <label htmlFor="product-media-image">URL gambar langsung (opsional)</label>
            <input id="product-media-image" type="url" inputMode="url" placeholder="https://cdn.example.com/product-image.jpg" value={imageUrl} onChange={(event) => setImageUrl(event.target.value)} />
            <label htmlFor="product-media-video">URL video langsung (opsional)</label>
            <input id="product-media-video" type="url" inputMode="url" placeholder="https://cdn.example.com/product-video.mp4" value={videoUrl} onChange={(event) => setVideoUrl(event.target.value)} />
            <label className="media-rights-confirmation">
              <input type="checkbox" checked={rightsConfirmed} onChange={(event) => setRightsConfirmed(event.target.checked)} />
              Saya memiliki izin/hak untuk menggunakan media ini dalam konten promosi affiliate.
            </label>
            <button type="button" onClick={() => void saveMedia()} disabled={saving || !rightsConfirmed}>{saving ? "Menyimpan…" : "Simpan URL media"}</button>
          </>}
        </div>
      )}
      {error && <div className="shopee-import-error" role="alert"><strong>Media belum tersimpan</strong><p>{error}</p></div>}
      {notice && <div className="shopee-import-success" role="status"><strong>Berhasil</strong><p>{notice}</p></div>}
      <p className="shopee-import-note">AffiliateOS tidak mengambil gambar/video dari HTML halaman Shopee. URL yang dimasukkan akan diperiksa saat proses media discovery; konten hanya dibuat setelah produk lolos seleksi akhir dan media siap digunakan.</p>
      <button type="button" className="secondary-button" onClick={() => void loadProducts(search)} disabled={loading || saving}>Muat ulang katalog</button>
    </article>
  );
}
