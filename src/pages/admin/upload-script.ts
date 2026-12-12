import { fetchGalleryListPages } from "../../lib/gallery-pages.js";
import { planUploadBatches } from "../../lib/upload-batching.js";
import { isValidUploadCategory } from "../../lib/upload-category.js";

export default function initUploadPage() {
    // Do nothing during SSR
    if (typeof document === "undefined") return;

    document.addEventListener("DOMContentLoaded", () => {
        // Grab DOM elements with concrete types (same pattern as manage-script.ts)
        const formEl = document.getElementById("admin-upload-form") as HTMLFormElement;
        const categoryEl = document.getElementById("category") as unknown as HTMLSelectElement;
        const fileInput = document.getElementById("fileInput") as HTMLInputElement;
        const statusEl = document.getElementById("status") as HTMLDivElement;
        const resultEl = document.getElementById("result") as HTMLDivElement;
        const submitBtn = document.getElementById("submitBtn") as HTMLButtonElement;
        const subfolderSelectEl = document.getElementById("subfolder-select") as unknown as HTMLSelectElement;
        const subfolderCustomEl = document.getElementById("subfolder-custom") as HTMLInputElement;

        function sanitizeSubfolderInput(raw: string): string | null {
            let s = (raw || "").trim();
            if (!s) return null;

            // normalize slashes
            s = s.replace(/\\/g, "/");

            // block traversal + absolute + control chars
            if (s.includes("..")) return null;
            if (s.startsWith("/")) return null;
            if (/[\u0000-\u001F\u007F]/.test(s)) return null;

            // collapse repeated slashes and trim trailing
            s = s.replace(/\/+/g, "/").replace(/\/+$/, "");

            // prevent empty segments from sneaking in
            const parts = s.split("/").filter(Boolean);
            if (!parts.length) return null;

            // Optional: keep names reasonably safe for R2 keys/UI
            // (allows letters, numbers, space, underscore, dash)
            // If you want to be permissive, remove this block.
            for (const p of parts) {
                if (!/^[a-zA-Z0-9 _-]+$/.test(p)) return null;
            }

            return parts.join("/");
        }

        // Runtime safety: if markup is missing, bail out quietly
        if (
            !formEl ||
            !categoryEl ||
            !fileInput ||
            !statusEl ||
            !resultEl ||
            !submitBtn ||
            !subfolderSelectEl ||
            !subfolderCustomEl
        ) {
            console.error("[upload] Missing one or more admin upload elements");
            return;
        }

        const subfoldersByCategory = new Map<string, Set<string>>();
        const defaultStatusText = statusEl.textContent || "";

        // The category starts blank ("Choose a category"). Upload and folder
        // selection stay disabled until a valid category is explicitly chosen;
        // Highlights is flat, so it never takes a subfolder.
        function syncControls(): void {
            const valid = isValidUploadCategory(categoryEl.value);
            submitBtn.disabled = !valid;
            subfolderSelectEl.disabled = !valid || categoryEl.value === "Highlights";
        }
        syncControls();

        type StatusVariant = "info" | "success" | "error";

        function flashStatus(
            message: string,
            variant: StatusVariant = "info",
            timeoutMs = 2200
        ) {
            statusEl.textContent = message;
            statusEl.classList.remove("status--success", "status--error");

            if (variant === "success") statusEl.classList.add("status--success");
            if (variant === "error") statusEl.classList.add("status--error");

            if (timeoutMs > 0) {
                setTimeout(() => {
                    statusEl.textContent = defaultStatusText || "";
                    statusEl.classList.remove("status--success", "status--error");
                }, timeoutMs);
            }
        }

        // same base we use for uploads
        const API_BASE =
            import.meta.env.DEV
                ? (import.meta.env.PUBLIC_GALLERY_API ||
                    "https://kilcon.work/api/gallery-api")
                : "/api/gallery-api";

        async function loadAllFolders(): Promise<void> {
            try {
                // Paged (?after=<next>), bounded.
                const pages = await fetchGalleryListPages(
                    (u) => fetch(u, { credentials: "include" }),
                    new URL(`${API_BASE}?all=1`, location.href).toString(),
                    (j) => j.projects,
                );
                const projects = pages.items as any[];
                if (!pages.ok) flashStatus("Failed to load folder list.", "error", 3000);
                else if (!pages.complete) {
                    flashStatus("Only part of the folder list loaded; an existing folder may be missing from the menu.", "error", 6000);
                }

                subfoldersByCategory.clear();

                for (const p of projects) {
                    const rawPrefix: string =
                        (p && (p.prefix as string)) ||
                        decodeURIComponent((p && (p.slug as string)) || "");

                    if (!rawPrefix) continue;

                    const noSlash = rawPrefix.replace(/\/$/, "");
                    const [top, ...rest] = noSlash.split("/");
                    if (!top || !rest.length) continue;

                    const folderName = rest.join("/");
                    if (!folderName) continue;

                    if (!subfoldersByCategory.has(top)) {
                        subfoldersByCategory.set(top, new Set<string>());
                    }

                    subfoldersByCategory.get(top)!.add(folderName);
                }

                rebuildSubfolderSelect();
            } catch (e) {
                console.error("[upload] failed to load folders", e);
                flashStatus("Failed to load folder list.", "error", 3000);
            }
        }

        function rebuildSubfolderSelect(): void {
            const category = (categoryEl.value || "").trim();
            const isHighlights = category === "Highlights";

            subfolderSelectEl.innerHTML = "";

            // always have base options
            subfolderSelectEl.appendChild(new Option("— Select folder —", ""));

            const set =
                subfoldersByCategory.get(category) ||
                subfoldersByCategory.get(category.toLowerCase()) ||
                new Set<string>();

            const sorted = Array.from(set).sort((a, b) =>
                a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })
            );

            for (const name of sorted) {
                const label = name.replace(/_/g, " ");
                subfolderSelectEl.appendChild(new Option(label, name));
            }

            subfolderSelectEl.appendChild(new Option("➕ Create new folder…", "__NEW__"));
            subfolderSelectEl.value = "";
            subfolderCustomEl.style.display = "none";
            subfolderCustomEl.value = "";
        }

        // reload list when category changes
        categoryEl.addEventListener("change", () => {
            rebuildSubfolderSelect();
            syncControls();
            subfolderCustomEl.style.display = "none";
            subfolderCustomEl.value = "";
        });

        subfolderSelectEl.addEventListener("change", () => {
            if (subfolderSelectEl.value === "__NEW__") {
                subfolderCustomEl.style.display = "block";
                subfolderCustomEl.focus();
            } else {
                subfolderCustomEl.style.display = "none";
                subfolderCustomEl.value = "";
            }
        });

        // initial load
        void loadAllFolders();

        formEl.addEventListener("submit", async (e: SubmitEvent) => {
            e.preventDefault();

            // Never fall back to a default category: require an explicit choice.
            const category = categoryEl.value;
            if (!isValidUploadCategory(category)) {
                flashStatus("Please choose a category.", "error", 2600);
                syncControls();
                return;
            }

            const files = fileInput.files;
            if (!files || !files.length) {
                flashStatus("Please choose at least one image.", "error", 2600);
                return;
            }

            let subfolder = "";

            const isHighlights = category === "Highlights";

            if (!isHighlights) {
                // 1) existing folder from dropdown
                if (subfolderSelectEl.value && subfolderSelectEl.value !== "__NEW__") {
                    subfolder = subfolderSelectEl.value.trim();
                }

                // 2) "Create new" path → use custom text
                if (!subfolder && subfolderSelectEl.value === "__NEW__") {
                    subfolder = subfolderCustomEl.value.trim();
                }

                // 3) Fallbacks
                if (!subfolder) {
                    if (category === "Projects") {
                        const first = files[0];
                        const base = (first.webkitRelativePath || first.name || "project").split(
                            "/"
                        )[0];
                        subfolder = base || "project";
                    } else {
                        subfolder = "misc";
                    }
                }

                const sanitized = sanitizeSubfolderInput(subfolder);
                if (!sanitized) {
                    flashStatus("Invalid folder name.", "error", 3000);
                    syncControls();
                    return;
                }
                subfolder = sanitized;
            }

            // Batching and limits live in src/lib/upload-batching.js (tested
            // against the Gallery Worker's limits).
            const REASONS: Record<string, string> = {
                "empty": "file is empty",
                "too-large": "file is larger than 25 MB",
                "unsupported-extension": "only JPG, PNG, WebP and AVIF are supported",
                "not-an-image": "file is not a valid image",
                "truncated": "file is incomplete or damaged",
                "extension-mismatch": "file contents don't match its extension",
                "mime-mismatch": "file type doesn't match its contents",
                "invalid-path": "invalid file or folder name",
                "too-many-files": "too many files in one request",
                "store-failed": "could not be saved; try uploading it again",
                "exists": "a photo with this name is already in the folder (nothing was overwritten); rename the file to add it",
                "retired": "this name belonged to a deleted or renamed photo and can't be reused yet; rename the file",
                "folder-full": "the folder is full; ask for gallery maintenance",
                "changed": "the file changed on the server while uploading (nothing was overwritten); try again",
            };
            const escapeHtml = (s: string) =>
                s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

            const { batches, rejected } = planUploadBatches(Array.from(files), (file: File) => {
                const cleanedName = file.name || "image";
                return isHighlights
                    ? `${category}/${cleanedName}`
                    : `${category}/${subfolder}/${cleanedName}`.replace(/\/+/g, "/");
            });

            flashStatus("Uploading…", "info", 0);
            resultEl.innerHTML = "";
            submitBtn.disabled = true;

            const urls: string[] = [];
            let failedRequests = 0;
            let lastError = "";

            try {
                for (let i = 0; i < batches.length; i++) {
                    if (batches.length > 1) {
                        flashStatus(`Uploading batch ${i + 1} of ${batches.length}…`, "info", 0);
                    }
                    const formData = new FormData();
                    for (const { path, file } of batches[i]) formData.append(path, file);

                    try {
                        const res = await fetch(`${API_BASE}/upload`, {
                            method: "POST",
                            body: formData,
                            credentials: "include",
                        });
                        const data: any = await res.json().catch(() => ({}));
                        if (Array.isArray(data.urls)) urls.push(...data.urls.filter((u: unknown) => typeof u === "string"));
                        if (Array.isArray(data.rejected)) {
                            for (const r of data.rejected) {
                                rejected.push({
                                    name: String(r?.name || "").split("/").pop() || "file",
                                    reason: String(r?.reason || ""),
                                });
                            }
                        }
                        if (!res.ok && !Array.isArray(data.rejected)) {
                            failedRequests++;
                            lastError = data?.error || `Server returned ${res.status}.`;
                        }
                    } catch (err) {
                        console.error(err);
                        failedRequests++;
                        lastError = "Network error – see console.";
                    }
                }

                const list = urls
                    .map((u) => `<li><a href="${escapeHtml(u)}" target="_blank" rel="noreferrer">${escapeHtml(u)}</a></li>`)
                    .join("");
                const rejectedList = rejected
                    .map((r) => `<li>${escapeHtml(r.name)}: ${escapeHtml(REASONS[r.reason] || r.reason || "rejected")}</li>`)
                    .join("");

                let html = `<p>Uploaded ${urls.length} file${urls.length === 1 ? "" : "s"}.</p>`;
                if (list) html += `<ul>${list}</ul>`;
                if (rejectedList) html += `<p>Not uploaded (${rejected.length}):</p><ul>${rejectedList}</ul>`;
                if (failedRequests) html += `<p>${failedRequests} request(s) failed: ${escapeHtml(lastError)}</p>`;
                resultEl.innerHTML = html;

                if (urls.length && !rejected.length && !failedRequests) {
                    flashStatus("Upload complete.", "success");
                    fileInput.value = "";
                } else if (urls.length) {
                    flashStatus("Some files were not uploaded.", "error", 5000);
                } else {
                    flashStatus("Upload failed.", "error", 5000);
                }
                if (urls.length) void loadAllFolders();
            } finally {
                syncControls();
            }
        });
    });
}