import { useEffect, useRef, useState } from "react";
import type { Product } from "@affiliateos/shared";
import { api, type ProductMediaAssetView, type ProductMediaRightsAuditView, type ProductMediaRightsBasis } from "../api/client";

type ReviewForm = { rightsBasis: ProductMediaRightsBasis; rightsEvidenceUrl: string; sourcePublisher: string; reason: string };
const basisOptions: Array<{ value: ProductMediaRightsBasis; label: string }> = [
  { value: "explicit_permission", label: "Izin tertulis eksplisit" },
  { value: "license", label: "Lisensi" },
  { value: "public_domain", label: "Domain publik" },
  { value: "user_owned", label: "Milik sendiri" },
  { value: "platform_authorization", label: "Otorisasi platform" }
];
const initialForm = (): ReviewForm => ({ rightsBasis: "explicit_permission", rightsEvidenceUrl: "", sourcePublisher: "", reason: "" });
const safeEvidenceUrl = (value: string | null): string | undefined => { try { const url = new URL(value ?? ""); return url.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined; } catch { return undefined; } };

function ProductMediaAssetPreview({ productId, asset }: { productId: string; asset: ProductMediaAssetView }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const startedRef = useRef(false);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || startedRef.current) return;
    let active = true;
    const load = () => {
      if (!active || startedRef.current) return;
      startedRef.current = true;
      setAttempted(true);
      void api.productMediaPreview(productId, asset.id)
        .then((response) => { if (active) setPreviewUrl(response.url); })
        .catch(() => { if (active) setPreviewUrl(""); });
    };
    if (typeof IntersectionObserver === "undefined") { load(); return () => { active = false; }; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer.disconnect(); load(); }
    }, { rootMargin: "160px" });
    observer.observe(element);
    return () => { active = false; observer.disconnect(); };
  }, [productId, asset.id, retryCount]);
  return <div className="product-media-rights-preview" ref={containerRef}>
    {!attempted ? <span>Preview dimuat saat mendekati layar</span>
      : previewUrl === null ? <span>Memuat preview privat…</span>
      : previewUrl === "" ? <><span>Preview privat tidak tersedia.</span><button type="button" onClick={() => { startedRef.current = false; setPreviewUrl(null); setAttempted(false); setRetryCount((count) => count + 1); }}>Coba lagi</button></>
      : asset.kind === "video" ? <video src={previewUrl} controls preload="metadata" />
      : <img src={previewUrl} alt={`Media produk ${asset.productId}`} loading="lazy" />}
  </div>;
}

export function ProductMediaRightsPanel() {
  const [isAdmin, setIsAdmin] = useState(false);
  const [panelVisible, setPanelVisible] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const [checkingRole, setCheckingRole] = useState(true);
  const [products, setProducts] = useState<Product[]>([]);
  const [productsCursor, setProductsCursor] = useState<string | null>(null);
  const [productsHaveMore, setProductsHaveMore] = useState(false);
  const [productId, setProductId] = useState("");
  const [assets, setAssets] = useState<ProductMediaAssetView[]>([]);
  const [audits, setAudits] = useState<Record<string, ProductMediaRightsAuditView[]>>({});
  const [loadedAuditIds, setLoadedAuditIds] = useState<Set<string>>(new Set());
  const [loadingAuditIds, setLoadingAuditIds] = useState<Set<string>>(new Set());
  const [auditErrors, setAuditErrors] = useState<Record<string, string>>({});
  const [forms, setForms] = useState<Record<string, ReviewForm>>({});
  const [identityReasons, setIdentityReasons] = useState<Record<string, string>>({});
  const [identityAudits, setIdentityAudits] = useState<Record<string, Array<{ id: string; assetId: string; productId: string; actorId: string; actorRole: string; action: "verify" | "reject"; reason: string; previousIdentityStatus: string; newIdentityStatus: string; createdAt: string }>>>({});
  const [loadedIdentityAuditIds, setLoadedIdentityAuditIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [busyAssetId, setBusyAssetId] = useState<string | null>(null);
  const [generatingIllustration, setGeneratingIllustration] = useState(false);
  const [uploadingProductMedia, setUploadingProductMedia] = useState(false);
  const [uploadKind, setUploadKind] = useState<"image" | "video">("image");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPublisher, setUploadPublisher] = useState("user-provided");
  const [uploadLandingPageUrl, setUploadLandingPageUrl] = useState("");
  const [uploadLicense, setUploadLicense] = useState("");
  const [uploadLicenseUrl, setUploadLicenseUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const productSelectionSequence = useRef(0);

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
    let active = true;
    api.me().then(async (user) => {
      if (!active) return;
      if (user.role !== "admin") return;
      setIsAdmin(true);
      const response = await api.productsPage({ limit: 25 });
      if (!active) return;
      setProducts(response.data);
      setProductsCursor(response.nextCursor);
      setProductsHaveMore(response.hasMore);
      if (response.data[0]) setProductId(response.data[0].id);
    }).catch((requestError: unknown) => {
      if (active) setError(requestError instanceof Error ? requestError.message : "Tidak dapat memeriksa hak akses admin.");
    }).finally(() => { if (active) setCheckingRole(false); });
    return () => { active = false; };
  }, [panelVisible]);

  const loadMoreProducts = async () => { if (!productsCursor) return; try { const page = await api.productsPage({ cursor: productsCursor, limit: 25 }); setProducts((current) => [...current, ...page.data]); setProductsCursor(page.nextCursor); setProductsHaveMore(page.hasMore); } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Produk berikutnya gagal dimuat."); } };

  const loadAssets = async (selectedProductId: string) => {
    const requestId = ++requestSequence.current;
    setAssets([]);
    setAudits({});
    setLoadedAuditIds(new Set());
    setLoadingAuditIds(new Set());
    setAuditErrors({});
    if (!selectedProductId) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const response = await api.productMediaAssets(selectedProductId);
      if (requestId !== requestSequence.current) return;
      setAssets(response.data);
    } catch (requestError) {
      if (requestId === requestSequence.current) setError(requestError instanceof Error ? requestError.message : "Gagal memuat aset media produk.");
    } finally {
      if (requestId === requestSequence.current) setLoading(false);
    }
  };

  const uploadManualProductMedia = async () => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    const selectedFile = uploadFile;
    if (!selectedProductId || !selectedFile) return;
    const allowedTypes = uploadKind === "image"
      ? ["image/jpeg", "image/png", "image/webp"]
      : ["video/mp4"];
    if (!allowedTypes.includes(selectedFile.type)) {
      setError("Pilih JPEG, PNG, atau WebP untuk gambar; MP4 untuk video.");
      return;
    }
    setUploadingProductMedia(true); setError(null); setNotice(null);
    try {
      await api.uploadProductMedia(selectedProductId, uploadKind, selectedFile, {
        sourcePublisher: uploadPublisher.trim() || "user-provided",
        ...(uploadLandingPageUrl.trim() ? { sourceLandingPageUrl: uploadLandingPageUrl.trim() } : {}),
        ...(uploadLicense.trim() ? { sourceLicense: uploadLicense.trim() } : {}),
        ...(uploadLicenseUrl.trim() ? { sourceLicenseUrl: uploadLicenseUrl.trim() } : {})
      });
      if (selectionRequestId !== productSelectionSequence.current) return;
      setUploadFile(null);
      const input = document.getElementById("product-media-manual-file") as HTMLInputElement | null;
      if (input) input.value = "";
      setNotice("Media berhasil diunggah. Metadata hak tetap UNVERIFIED dan tidak memblokir publikasi; cocokkan identitas produk jika media merepresentasikan produk.");
      await loadAssets(selectedProductId);
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Upload media produk gagal.");
    } finally {
      if (selectionRequestId === productSelectionSequence.current) setUploadingProductMedia(false);
    }
  };

  const generateAIIllustration = async () => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    if (!selectedProductId) return;
    setGeneratingIllustration(true); setError(null); setNotice(null);
    try {
      const result = await api.generateProductAbstractIllustration(selectedProductId);
      if (selectionRequestId !== productSelectionSequence.current) return;
      setNotice(result.generated
        ? "Ilustrasi AI abstrak berhasil dibuat dan disimpan. Ini bukan foto atau gambaran fisik produk; metadata hak tetap opsional dan tidak memblokir publikasi."
        : "Ilustrasi AI yang sudah ada digunakan kembali tanpa biaya generasi baru.");
      await loadAssets(selectedProductId);
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Ilustrasi AI gagal dibuat.");
    } finally {
      setGeneratingIllustration(false);
    }
  };

  const generateTemplateVideo = async () => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    if (!selectedProductId) return;
    setGeneratingIllustration(true); setError(null); setNotice(null);
    try {
      const result = await api.generateIllustrativeProductVideo(selectedProductId);
      if (selectionRequestId !== productSelectionSequence.current) return;
      setNotice(result.generated
        ? "Video ilustratif template berhasil dibuat dan disimpan. Video ini tidak menampilkan produk fisik; metadata hak tidak menjadi syarat publikasi."
        : "Video ilustratif yang sudah ada digunakan kembali.");
      await loadAssets(selectedProductId);
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Video ilustratif gagal dibuat.");
    } finally {
      setGeneratingIllustration(false);
    }
  };

  const selectProduct = (selectedProductId: string) => {
    productSelectionSequence.current += 1;
    requestSequence.current += 1;
    setAssets([]);
    setAudits({});
    setLoadedAuditIds(new Set());
    setLoadingAuditIds(new Set());
    setAuditErrors({});
    setBusyAssetId(null);
    setUploadFile(null);
    setUploadingProductMedia(false);
    const fileInput = document.getElementById("product-media-manual-file") as HTMLInputElement | null;
    if (fileInput) fileInput.value = "";
    setError(null);
    setNotice(null);
    setProductId(selectedProductId);
  };

  useEffect(() => { if (panelVisible && isAdmin && productId) void loadAssets(productId); }, [panelVisible, isAdmin, productId]);

  const loadRightsAudits = async (assetId: string) => {
    if (loadedAuditIds.has(assetId) || loadingAuditIds.has(assetId)) return;
    const requestId = requestSequence.current;
    const selectedProductId = productId;
    setLoadingAuditIds((current) => new Set(current).add(assetId));
    setAuditErrors((current) => ({ ...current, [assetId]: "" }));
    try {
      const response = await api.productMediaRightsAudits(selectedProductId, assetId);
      if (requestId !== requestSequence.current) return;
      setAudits((current) => ({ ...current, [assetId]: response.data }));
      setLoadedAuditIds((current) => new Set(current).add(assetId));
    } catch (requestError) {
      if (requestId === requestSequence.current) setAuditErrors((current) => ({
        ...current, [assetId]: requestError instanceof Error ? requestError.message : "Riwayat hak media tidak dapat dimuat."
      }));
    } finally {
      if (requestId === requestSequence.current) setLoadingAuditIds((current) => {
        const next = new Set(current); next.delete(assetId); return next;
      });
    }
  };

  const updateForm = (assetId: string, field: keyof ReviewForm, value: string) => {
    setForms((current) => ({ ...current, [assetId]: { ...(current[assetId] ?? initialForm()), [field]: value } }));
  };

  const verify = async (asset: ProductMediaAssetView) => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    const form = forms[asset.id] ?? initialForm();
    if (!form.rightsEvidenceUrl.trim() || !form.sourcePublisher.trim() || !form.reason.trim()) {
      setError("Lengkapi URL bukti HTTPS, pemilik/penerbit media, dan alasan pemeriksaan.");
      return;
    }
    setBusyAssetId(asset.id); setError(null); setNotice(null);
    try {
      await api.reviewProductMediaRights(selectedProductId, asset.id, {
        status: "verified", rightsBasis: form.rightsBasis, rightsEvidenceUrl: form.rightsEvidenceUrl.trim(),
        sourcePublisher: form.sourcePublisher.trim(), reason: form.reason.trim()
      });
      if (selectionRequestId !== productSelectionSequence.current) return;
      setNotice("Metadata hak berhasil dicatat dalam audit.");
      await loadAssets(selectedProductId);
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Pencatatan metadata hak gagal.");
    } finally { if (selectionRequestId === productSelectionSequence.current) setBusyAssetId(null); }
  };

  const reviewIdentity = async (asset: ProductMediaAssetView, status: "verified" | "rejected") => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    const reason = (identityReasons[asset.id] ?? "").trim();
    if (!reason) { setError("Isi alasan pemeriksaan identitas produk terlebih dahulu."); return; }
    if (status === "verified" && !window.confirm("Konfirmasi bahwa media ini benar-benar menampilkan produk dan varian yang dipilih, dengan detail penting yang cocok? Media ilustratif atau template yang tidak menampilkan produk fisik tidak boleh diverifikasi.")) return;
    setBusyAssetId(asset.id); setError(null); setNotice(null);
    try {
      await api.reviewProductMediaIdentity(selectedProductId, asset.id, { status, reason });
      if (selectionRequestId !== productSelectionSequence.current) return;
      setNotice(status === "verified" ? "Identitas produk diverifikasi dan dicatat dalam audit." : "Identitas produk ditolak dan dicatat dalam audit.");
      await loadAssets(selectedProductId);
      setIdentityAudits((current) => { const next = { ...current }; delete next[asset.id]; return next; });
      setLoadedIdentityAuditIds((current) => { const next = new Set(current); next.delete(asset.id); return next; });
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Review identitas produk gagal.");
    } finally { if (selectionRequestId === productSelectionSequence.current) setBusyAssetId(null); }
  };

  const loadIdentityAudits = async (assetId: string) => {
    if (loadedIdentityAuditIds.has(assetId)) return;
    try {
      const response = await api.productMediaIdentityAudits(productId, assetId);
      setIdentityAudits((current) => ({ ...current, [assetId]: response.data }));
      setLoadedIdentityAuditIds((current) => new Set(current).add(assetId));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Riwayat pemeriksaan identitas gagal dimuat.");
    }
  };

  const revoke = async (asset: ProductMediaAssetView) => {
    const selectedProductId = productId;
    const selectionRequestId = productSelectionSequence.current;
    const reason = (forms[asset.id] ?? initialForm()).reason.trim();
    if (!reason) { setError("Isi alasan perubahan metadata terlebih dahulu."); return; }
    if (!window.confirm("Ubah status metadata hak menjadi revoked? Perubahan ini hanya untuk audit dan tidak memengaruhi kelayakan publikasi.")) return;
    setBusyAssetId(asset.id); setError(null); setNotice(null);
    try {
      await api.reviewProductMediaRights(selectedProductId, asset.id, { status: "revoked", reason });
      if (selectionRequestId !== productSelectionSequence.current) return;
      setNotice("Status metadata hak diperbarui menjadi revoked dan dicatat dalam audit.");
      await loadAssets(selectedProductId);
    } catch (requestError) {
      if (selectionRequestId === productSelectionSequence.current) setError(requestError instanceof Error ? requestError.message : "Perubahan metadata hak gagal.");
    } finally { if (selectionRequestId === productSelectionSequence.current) setBusyAssetId(null); }
  };

  if (checkingRole) return <section className="analytics-section" ref={panelRef}><p className="empty">Memeriksa akses admin…</p></section>;
  if (!isAdmin) return null;

  return (
    <section className="analytics-section" id="product-media-rights" ref={panelRef}>
      <div className="section-heading">
        <div><p className="eyebrow">Metadata asal-usul media</p><h2>Media produk dan audit sumber</h2></div>
        <span>Khusus admin</span>
      </div>
      <p className="analytics-note">Bagian ini menyimpan metadata asal-usul dan penggunaan media untuk kebutuhan audit internal. Status metadata hak bukan syarat seleksi, kesiapan, pengiriman, atau publikasi. Pemeriksaan identitas produk dan integritas file tetap berlaku secara terpisah.</p>
      <div className="affiliate-form">
        <label htmlFor="product-media-rights-product">Produk</label>
        <select id="product-media-rights-product" value={productId} disabled={generatingIllustration || uploadingProductMedia} onChange={(event) => selectProduct(event.target.value)}>
          <option value="">Pilih produk</option>
          {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
        </select>
        {productsHaveMore && <button type="button" className="secondary-button" onClick={() => void loadMoreProducts()}>Muat 25 produk berikutnya</button>}
        <button type="button" onClick={() => void loadAssets(productId)} disabled={!productId || loading || Boolean(busyAssetId) || generatingIllustration || uploadingProductMedia}>Muat ulang aset</button>
      </div>
      <div className="affiliate-form" aria-label="Unggah media produk secara manual">
        <h3>Unggah media produk</h3>
        <p className="analytics-note">Unggah media yang sesuai untuk materi promosi. Informasi sumber dan penggunaan dapat dicatat sebagai metadata audit. Upload tidak otomatis membuktikan identitas produk. Jika aset merepresentasikan produk, identitasnya tetap harus cocok dengan snapshot produk. Metadata hak bersifat opsional dan tidak mengunci publikasi.</p>
        <label htmlFor="product-media-manual-kind">Jenis media</label>
        <select id="product-media-manual-kind" value={uploadKind} disabled={!productId || uploadingProductMedia} onChange={(event) => { setUploadKind(event.target.value as "image" | "video"); setUploadFile(null); const input = document.getElementById("product-media-manual-file") as HTMLInputElement | null; if (input) input.value = ""; }}>
          <option value="image">Gambar</option>
          <option value="video">Video MP4</option>
        </select>
        <label htmlFor="product-media-manual-file">File media</label>
        <input id="product-media-manual-file" type="file" accept={uploadKind === "image" ? "image/jpeg,image/png,image/webp" : "video/mp4"} disabled={!productId || uploadingProductMedia} onChange={(event) => setUploadFile(event.currentTarget.files?.[0] ?? null)} />
        {uploadFile && <small>{uploadFile.name} · {uploadFile.size.toLocaleString("id-ID")} byte</small>}
        <label htmlFor="product-media-manual-publisher">Pemilik / penerbit sumber (opsional)</label>
        <input id="product-media-manual-publisher" value={uploadPublisher} disabled={uploadingProductMedia} onChange={(event) => setUploadPublisher(event.target.value)} />
        <label htmlFor="product-media-manual-source">Halaman sumber (opsional, HTTPS)</label>
        <input id="product-media-manual-source" type="url" value={uploadLandingPageUrl} disabled={uploadingProductMedia} onChange={(event) => setUploadLandingPageUrl(event.target.value)} placeholder="https://…" />
        <label htmlFor="product-media-manual-license">Lisensi (opsional)</label>
        <input id="product-media-manual-license" value={uploadLicense} disabled={uploadingProductMedia} onChange={(event) => setUploadLicense(event.target.value)} />
        <label htmlFor="product-media-manual-license-url">URL lisensi (opsional, HTTPS)</label>
        <input id="product-media-manual-license-url" type="url" value={uploadLicenseUrl} disabled={uploadingProductMedia} onChange={(event) => setUploadLicenseUrl(event.target.value)} placeholder="https://…" />
        <button type="button" onClick={() => void uploadManualProductMedia()} disabled={!productId || !uploadFile || uploadingProductMedia || loading || Boolean(busyAssetId) || generatingIllustration}>
          {uploadingProductMedia ? "Mengunggah media…" : "Unggah media produk"}
        </button>
      </div>
      <div className="affiliate-form">
        <p className="analytics-note">Jalur 3: buat karya visual AI abstrak sebagai dekorasi promosi (bukan foto atau representasi produk), atau video teks template. Metadata hak pada hasil baru dapat tetap UNVERIFIED; status tersebut tidak memblokir publikasi. Aset yang merepresentasikan produk tetap tunduk pada pemeriksaan identitas.</p>
        <button type="button" onClick={() => void generateAIIllustration()} disabled={!productId || loading || Boolean(busyAssetId) || generatingIllustration || uploadingProductMedia}>
          {generatingIllustration ? "Membuat media…" : "Buat ilustrasi AI abstrak"}
        </button>
        <button type="button" className="secondary-button" onClick={() => void generateTemplateVideo()} disabled={!productId || loading || Boolean(busyAssetId) || generatingIllustration || uploadingProductMedia}>
          Buat video ilustratif template
        </button>
      </div>
      {loading && <p className="empty">Memuat media dan preview privat…</p>}
      {!loading && productId && assets.length === 0 && <p className="empty">Belum ada aset media tersimpan untuk produk ini.</p>}
      <div className="product-media-rights-list">
        {assets.map((asset) => {
          const form = forms[asset.id] ?? initialForm();
          return (
            <article className="product-media-rights-item" key={asset.id}>
              <ProductMediaAssetPreview productId={productId} asset={asset} />
              <div className="product-media-rights-details">
                <div className="panel-heading">
                  <div><p className="eyebrow">{asset.kind} · {asset.mimeType}</p><h3>{asset.id.slice(0, 8)}</h3></div>
                  <span className={`badge ${asset.rightsStatus === "verified" ? "active" : "inactive"}`}>{asset.rightsStatus}</span>
                </div>
                <small>{(asset.byteSize / 1024).toFixed(1)} KiB · SHA-256 {asset.sha256.slice(0, 16)}…</small>
                <p className="analytics-note">
                  Metadata teknis: {asset.width && asset.height ? `${asset.width} × ${asset.height} px` : "dimensi belum diketahui"}
                  {asset.durationMs != null ? ` · ${(asset.durationMs / 1000).toFixed(2)} detik` : ""}
                  {asset.kind === "video" ? ` · audio: ${asset.hasAudio == null ? "belum diketahui" : asset.hasAudio ? "ada" : "tidak terdeteksi"}` : ""}
                </p>
                <div className="product-media-readiness">
                  {(["instagram", "tiktok"] as const).map((platform) => {
                    const readiness = asset.technicalReadiness[platform];
                    const label = readiness.status === "ready" ? "Sesuai metadata" : readiness.status === "not_ready" ? "Tidak sesuai" : "Perlu pemeriksaan";
                    return <details key={platform}>
                      <summary>{platform === "instagram" ? "Instagram" : "TikTok"}: {label}</summary>
                      <ul>{readiness.checks.map((item) => <li key={item.key}>
                        <strong>{item.status === "pass" ? "Lulus" : item.status === "fail" ? "Gagal" : "Belum diketahui"}:</strong> {item.detail}
                      </li>)}</ul>
                      {readiness.limitations.map((item) => <small key={item}>{item}</small>)}
                    </details>;
                  })}
                </div>
                <small className="analytics-note">Penilaian ini hanya preflight teknis berdasarkan metadata tersimpan; status metadata hak tidak menjadi syarat publikasi. Codec, frame rate, dan batas akun tertentu mungkin masih perlu diperiksa.</small>
                {(asset.sourceLandingPageUrl || asset.sourceTitle || asset.sourceCreator || asset.sourceLicense || asset.sourceLicenseUrl) && (
                  <details className="product-media-rights-history">
                    <summary>Asal-usul media dan metadata sumber</summary>
                    {asset.sourceTitle && <p>{asset.sourceTitle}</p>}
                    {asset.sourceCreator && <p>Kreator: {asset.sourceCreator}{asset.sourceCreatorUrl && safeEvidenceUrl(asset.sourceCreatorUrl ?? null) ? <> · <a href={safeEvidenceUrl(asset.sourceCreatorUrl ?? null)!} target="_blank" rel="noreferrer">Profil kreator</a></> : ""}</p>}
                    {asset.sourceLicense && <p>Lisensi sumber: {asset.sourceLicense}{asset.sourceLicenseVersion ? ` ${asset.sourceLicenseVersion}` : ""}</p>}
                    {safeEvidenceUrl(asset.sourceLicenseUrl ?? null) && <p><a href={safeEvidenceUrl(asset.sourceLicenseUrl ?? null)!} target="_blank" rel="noreferrer">Buka ketentuan lisensi sumber</a></p>}
                    {safeEvidenceUrl(asset.sourceLandingPageUrl ?? null) && <p><a href={safeEvidenceUrl(asset.sourceLandingPageUrl ?? null)!} target="_blank" rel="noreferrer">Buka halaman sumber asli</a></p>}
                    <small className="analytics-note">Informasi ini adalah jejak sumber untuk audit. Metadata hak tidak menjadi prasyarat publikasi dan tidak menggantikan pemeriksaan identitas produk.</small>
                  </details>
                )}
                {asset.sourceProvider !== "openai" && asset.sourceProvider !== "affiliateos-illustrative-renderer" && (
                  <section className="affiliate-form" aria-label="Pemeriksaan identitas media produk">
                    <h4>Pemeriksaan identitas produk</h4>
                    <p className="analytics-note">Status metadata hak tidak membuktikan identitas produk. Cocokkan media yang merepresentasikan produk dengan produk dan variannya: merek, model, bentuk, warna, logo, serta kemasan. Ilustrasi dekoratif atau video template yang tidak menampilkan produk fisik tidak boleh diverifikasi sebagai identitas produk.</p>
                    <p className="analytics-note">Status identitas: {asset.identityStatus ?? "belum diperiksa"}{asset.identityReviewedAt ? ` · ${new Date(asset.identityReviewedAt).toLocaleString("id-ID")}` : ""}</p>
                    {asset.identityReviewReason && <p className="analytics-note">Alasan terakhir: {asset.identityReviewReason}</p>}
                    <label htmlFor={`identity-reason-${asset.id}`}>Alasan pemeriksaan identitas</label>
                    <textarea id={`identity-reason-${asset.id}`} rows={2} value={identityReasons[asset.id] ?? ""} onChange={(event) => setIdentityReasons((current) => ({ ...current, [asset.id]: event.target.value }))} disabled={busyAssetId === asset.id} />
                    <div className="product-media-rights-actions">
                      <button type="button" onClick={() => void reviewIdentity(asset, "verified")} disabled={Boolean(busyAssetId) || asset.identityStatus === "verified"}>Identitas sesuai</button>
                      <button type="button" className="secondary-button" onClick={() => void reviewIdentity(asset, "rejected")} disabled={Boolean(busyAssetId)}>Tolak identitas</button>
                    </div>
                    <details onToggle={(event) => { if (event.currentTarget.open) void loadIdentityAudits(asset.id); }}>
                      <summary>Riwayat pemeriksaan identitas</summary>
                      {!loadedIdentityAuditIds.has(asset.id) ? <p className="analytics-note">Muat riwayat saat dibuka.</p> : (identityAudits[asset.id] ?? []).length === 0 ? <p className="analytics-note">Belum ada catatan pemeriksaan identitas.</p> : <ol>{(identityAudits[asset.id] ?? []).map((entry) => <li key={entry.id}><strong>{entry.action === "verify" ? "Verifikasi" : "Penolakan"} · {entry.previousIdentityStatus} → {entry.newIdentityStatus}</strong><small>{new Date(entry.createdAt).toLocaleString("id-ID")} · {entry.actorId} ({entry.actorRole})</small><p>{entry.reason}</p></li>)}</ol>}
                    </details>
                  </section>
                )}
                {asset.rightsStatus === "verified" && <p className="analytics-note">Dasar: {asset.rightsBasis} · Penerbit: {asset.sourcePublisher} · Diverifikasi: {asset.rightsVerifiedAt ? new Date(asset.rightsVerifiedAt).toLocaleString("id-ID") : "—"}</p>}
                {safeEvidenceUrl(asset.rightsEvidenceUrl) && <p><a href={safeEvidenceUrl(asset.rightsEvidenceUrl)} target="_blank" rel="noreferrer">Buka bukti hak yang tercatat</a></p>}
                <details className="product-media-rights-history">
                  <summary onClick={() => { if (!loadedAuditIds.has(asset.id)) void loadRightsAudits(asset.id); }}>Riwayat pemeriksaan ({(audits[asset.id] ?? []).length})</summary>
                  {!loadedAuditIds.has(asset.id) && <p className="analytics-note">{loadingAuditIds.has(asset.id) ? "Memuat riwayat…" : auditErrors[asset.id] || "Riwayat dimuat saat bagian ini dibuka."}</p>}
                  {auditErrors[asset.id] && <button type="button" className="secondary-button" onClick={() => void loadRightsAudits(asset.id)}>Coba muat ulang riwayat</button>}
                  {(audits[asset.id] ?? []).length === 0
                    ? <p className="analytics-note">Belum ada catatan perubahan hak.</p>
                    : <ol>
                        {(audits[asset.id] ?? []).map((entry) => (
                          <li key={entry.id}>
                            <strong>{entry.action === "verify" ? "Verifikasi" : "Pencabutan"} · {entry.previousRightsStatus} → {entry.newRightsStatus}</strong>
                            <small>{new Date(entry.createdAt).toLocaleString("id-ID")} · {entry.actorId} ({entry.actorRole})</small>
                            <p>{entry.reason}</p>
                            {entry.rightsBasis && <small>Dasar: {entry.rightsBasis} · Penerbit: {entry.sourcePublisher ?? "—"}</small>}
                            {safeEvidenceUrl(entry.rightsEvidenceUrl) && <a href={safeEvidenceUrl(entry.rightsEvidenceUrl)} target="_blank" rel="noreferrer">Bukti pada saat pemeriksaan</a>}
                          </li>
                        ))}
                      </ol>}
                </details>
                <div className="affiliate-form">
                  <label htmlFor={`rights-basis-${asset.id}`}>Dasar hak</label>
                  <select id={`rights-basis-${asset.id}`} value={form.rightsBasis} onChange={(event) => updateForm(asset.id, "rightsBasis", event.target.value)} disabled={busyAssetId === asset.id}>
                    {basisOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                  <label htmlFor={`rights-evidence-${asset.id}`}>URL bukti (HTTPS)</label>
                  <input id={`rights-evidence-${asset.id}`} type="url" value={form.rightsEvidenceUrl} onChange={(event) => updateForm(asset.id, "rightsEvidenceUrl", event.target.value)} placeholder="https://…" disabled={busyAssetId === asset.id} />
                  <label htmlFor={`rights-publisher-${asset.id}`}>Pemilik / penerbit media</label>
                  <input id={`rights-publisher-${asset.id}`} value={form.sourcePublisher} onChange={(event) => updateForm(asset.id, "sourcePublisher", event.target.value)} disabled={busyAssetId === asset.id} />
                  <label htmlFor={`rights-reason-${asset.id}`}>Alasan pemeriksaan / pencabutan</label>
                  <textarea id={`rights-reason-${asset.id}`} value={form.reason} onChange={(event) => updateForm(asset.id, "reason", event.target.value)} rows={2} disabled={busyAssetId === asset.id} />
                  <div className="product-media-rights-actions">
                    <button type="button" onClick={() => void verify(asset)} disabled={Boolean(busyAssetId) || asset.rightsStatus === "verified"}>{busyAssetId === asset.id ? "Menyimpan…" : "Catat metadata hak"}</button>
                    {asset.rightsStatus !== "revoked" && <button type="button" className="secondary-button" onClick={() => void revoke(asset)} disabled={Boolean(busyAssetId)}>Tandai metadata dicabut</button>}
                  </div>
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {error && <p className="error-message" role="alert">{error}</p>}
      {notice && <p className="shopee-import-success" role="status">{notice}</p>}
    </section>
  );
}
