// ============================================================================
// 自定义 NAI 端点直连模块 (nai-direct.js)
// 为「智绘姬·段落生图 & NAI 极简前端」提供「自定义 NAI 端点 + 密钥」直连调用能力
//
// 协议口径参考 ST-BaiBai-Image (src/backends/nai.ts) 并与官方 image.novelai.net 对齐：
//   1) 端点地址自动补 /ai 前缀；填写完整端点（…/ai/generate-image）时自动识别复用
//   2) 生图：POST {base}/ai/generate-image，Authorization: Bearer <key>，响应为 zip，解包取首张图
//   3) 连接测试 / 额度查询：GET {base}/ai/user/subscription（第三方站无此接口时只验证可达）
//   4) 429 / 5xx 自动退避重试（优先遵循 Retry-After）
//   5) 通过 fetch 桥接：开启后把智绘姬发出的全部 NAI 请求改写到自定义端点并替换密钥，
//      同时支持把酒馆后端代理（/api/novelai/generate-image）的请求转为自定义端点直连
// ============================================================================

export const OFFICIAL_NAI_BASE = 'https://image.novelai.net';
export const DEFAULT_CUSTOM_NAI_MODEL = 'nai-diffusion-4-5-full';

export const CUSTOM_NAI_MODELS = [
    { value: 'nai-diffusion-5-full', label: 'NAI V5 Full（高质量）' },
    { value: 'nai-diffusion-5-full-medium', label: 'NAI V5 Full Medium（省流·14步）' },
    { value: 'nai-diffusion-5-curated', label: 'NAI V5 Curated' },
    { value: 'nai-diffusion-4-5-full', label: 'NAI V4.5 Full（推荐）' },
    { value: 'nai-diffusion-4-5-curated', label: 'NAI V4.5 Curated' },
    { value: 'nai-diffusion-4-full', label: 'NAI V4 Full' },
    { value: 'nai-diffusion-4-curated-preview', label: 'NAI V4 Curated' },
    { value: 'nai-diffusion-3', label: 'NAI V3' },
];

export const CUSTOM_NAI_SAMPLE_PROMPT =
    '1girl, solo, upper body, gentle smile, looking at viewer, long hair, soft lighting, cherry blossoms, depth of field, masterpiece, best quality, very aesthetic, absurdres';

export const CUSTOM_NAI_DEFAULT_NEGATIVE =
    'lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry';

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 10000;

export class NaiDirectError extends Error {
    constructor(message, { status = 0, code = '', retryAfterMs = 0 } = {}) {
        super(message);
        this.name = 'NaiDirectError';
        this.status = status;
        this.code = code;
        this.retryAfterMs = retryAfterMs || 0;
    }
}

/* ============================================================================
 * 配置规范化
 * ============================================================================ */

export function createDefaultCustomNaiConfig() {
    return {
        enabled: false,
        url: '',
        apiKey: '',
        model: DEFAULT_CUSTOM_NAI_MODEL,
        // 记录本插件自动写入智绘姬 novelaiApi 的密钥，便于关闭时安全还原（绝不覆盖用户自己填写的密钥）
        chatu8LastFilledKey: '',
    };
}

export function normalizeCustomNaiConfig(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const model = CUSTOM_NAI_MODELS.some((m) => m.value === r.model) ? r.model : DEFAULT_CUSTOM_NAI_MODEL;
    return {
        enabled: Boolean(r.enabled),
        url: String(r.url ?? '').trim(),
        apiKey: String(r.apiKey ?? '').trim(),
        model,
        chatu8LastFilledKey: String(r.chatu8LastFilledKey ?? '').trim(),
    };
}

export function isCustomNaiUsable(cfg) {
    const c = normalizeCustomNaiConfig(cfg);
    return Boolean(c.enabled && c.url && c.apiKey);
}

/* ============================================================================
 * 地址与基础工具（与 ST-BaiBai-Image 的 naiEndpoint 对齐并兼容完整端点）
 * ============================================================================ */

/**
 * 拼端点：base 去掉尾斜杠后补 /ai/<path>；
 * base 本身已是完整端点（以 /ai/<任意端点>、/ai 或 /<path> 结尾）时自动识别复用。
 */
export function resolveNaiUrl(rawBase, path) {
    const base = String(rawBase || '').trim().replace(/\/+$/, '');
    if (!base) throw new NaiDirectError('请先填写 NAI 端点地址', { code: 'EMPTY_URL' });
    const seg = String(path || '').replace(/^\/+/, '');
    if (!seg) return base;
    if (base.endsWith(`/ai/${seg}`) || base.endsWith(`/${seg}`)) return base;
    if (/\/ai$/i.test(base)) return `${base}/${seg}`;
    const m = base.match(/^(.*)\/ai\/[A-Za-z0-9._-]+$/i);
    if (m && m[1]) return `${m[1]}/ai/${seg}`;
    return `${base}/ai/${seg}`;
}

export function isNai5Model(model) {
    return String(model || '').includes('nai-diffusion-5');
}

export function isNai3Model(model) {
    return String(model || '').includes('nai-diffusion-3');
}

export function isNai45Or5Model(model) {
    const m = String(model || '');
    return m.includes('nai-diffusion-4-5') || m.includes('nai-diffusion-5');
}

export function naiRandomSeed() {
    return Math.floor(Math.random() * 2 ** 32);
}

function clampNumber(value, def, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
}

function clampInt(value, def, min, max) {
    return Math.round(clampNumber(value, def, min, max));
}

function roundTo64(value, def = 832) {
    const n = Math.round(Number(value) / 64) * 64;
    if (!Number.isFinite(n) || n < 256 || n > 2048) return def;
    return n;
}

function uint8ToBase64(bytes) {
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
}

function base64ToUint8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new NaiDirectError('请求已取消', { code: 'ABORTED' }));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new NaiDirectError('请求已取消', { code: 'ABORTED' }));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
    });
}

function resolveFetchImpl(fetchImpl) {
    if (typeof fetchImpl === 'function') return fetchImpl;
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') return window.fetch.bind(window);
    if (typeof fetch === 'function') return fetch;
    throw new NaiDirectError('当前环境不支持网络请求（fetch 不可用）');
}

function parseRetryAfterMs(headerValue) {
    const raw = String(headerValue || '').trim();
    if (!raw) return 0;
    const sec = Number(raw);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(MAX_RETRY_AFTER_MS, sec * 1000);
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - Date.now()));
    return 0;
}

/* ============================================================================
 * 请求体构造（NAI 官方协议：v4/v5 带 v4_prompt 结构，NAI3 带 sm/sm_dyn）
 * ============================================================================ */

/**
 * 构造 /ai/generate-image 请求体。
 * 支持参数：model, prompt, negativePrompt, width, height, steps, scale, sampler, noiseSchedule, seed,
 *           cfgRescale, sm, smDyn, dynamicThresholding, varietyBoost, skipCfgAboveSigma
 */
export function buildNaiGenerateBody(options = {}) {
    const model = String(options.model || DEFAULT_CUSTOM_NAI_MODEL);
    const isV5 = isNai5Model(model);
    const isV3 = isNai3Model(model);
    const isMedium = model.includes('nai-diffusion-5-full-medium');

    const prompt = String(options.prompt ?? '').trim();
    if (!prompt) throw new NaiDirectError('正向提示词不能为空', { code: 'EMPTY_PROMPT' });
    const negative = String(options.negativePrompt ?? '').trim();

    const width = roundTo64(options.width, 832);
    const height = roundTo64(options.height, 1216);
    const steps = isMedium ? 14 : clampInt(options.steps, isV5 ? 23 : 28, 1, 50);
    const sampler = isMedium ? 'k_euler_ancestral' : String(options.sampler || 'k_euler_ancestral');
    const scale = clampNumber(options.scale, 5, 1, 20);
    const cfgRescale = isMedium ? 0 : clampNumber(options.cfgRescale, 0, 0, 1);
    const noiseSchedule = String(options.noiseSchedule || (isV3 ? 'native' : 'karras'));
    const seed = Number.isFinite(Number(options.seed)) && Number(options.seed) > 0
        ? Math.floor(Number(options.seed))
        : naiRandomSeed();

    let skipCfg = null;
    if (Number.isFinite(Number(options.skipCfgAboveSigma)) && Number(options.skipCfgAboveSigma) > 0) {
        skipCfg = Number(options.skipCfgAboveSigma);
    } else if (options.varietyBoost && !isV5) {
        const magic = model.includes('nai-diffusion-4-5') ? 58 : 19;
        skipCfg = Math.sqrt((width * height) / 1011712) * magic;
    }

    const params = {
        params_version: isV5 ? 4 : 3,
        width,
        height,
        scale,
        sampler,
        steps,
        n_samples: 1,
        ucPreset: 3,
        qualityToggle: true,
        dynamic_thresholding: Boolean(options.dynamicThresholding),
        controlnet_strength: 1,
        legacy: false,
        legacy_uc: false,
        add_original_image: false,
        cfg_rescale: cfgRescale,
        noise_schedule: noiseSchedule,
        skip_cfg_above_sigma: skipCfg,
        legacy_v3_extend: false,
        stream: 'msgpack',
        seed,
        negative_prompt: negative,
        reference_strength_multiple: [],
        normalize_reference_strength_multiple: true,
        use_coords: false,
    };

    if (isV3) {
        params.sm = Boolean(options.sm);
        params.sm_dyn = Boolean(options.smDyn);
        params.reference_image_multiple = [];
        params.reference_information_extracted_multiple = [];
    } else {
        params.reference_image_multiple_cached = [];
        params.characterPrompts = [];
        params.v4_prompt = {
            caption: { base_caption: prompt, char_captions: [] },
            use_coords: false,
            use_order: true,
        };
        params.v4_negative_prompt = {
            caption: { base_caption: negative, char_captions: [] },
            legacy_uc: false,
        };
    }

    if (sampler === 'k_euler_ancestral') {
        params.deliberate_euler_ancestral_bug = false;
        params.prefer_brownian = true;
    }

    return {
        input: prompt,
        model,
        action: 'generate',
        parameters: params,
        use_new_shared_trial: true,
    };
}

/**
 * 把酒馆后端 /api/novelai/generate-image 的 tavernAIPayload 转为 NAI 直连请求体，
 * 用于让「酒馆端（client=jiuguan）」模式也能走自定义端点 + 自定义密钥。
 */
export function convertStNovelAiPayloadToBody(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    return buildNaiGenerateBody({
        model: p.model,
        prompt: p.prompt,
        negativePrompt: p.negative_prompt,
        width: p.width,
        height: p.height,
        steps: p.steps,
        scale: p.scale,
        sampler: p.sampler,
        noiseSchedule: p.scheduler,
        seed: p.seed,
        cfgRescale: p.cfg_rescale,
        sm: p.sm,
        smDyn: p.sm_dyn,
        dynamicThresholding: p.decrisper,
        varietyBoost: p.variety_boost,
    });
}

/* ============================================================================
 * ZIP 解析：从 NAI 响应 zip 中取出第一张图片
 * ============================================================================ */

async function inflateRawDeflate(data) {
    if (typeof DecompressionStream === 'function') {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([data]).stream().pipeThrough(ds);
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    throw new NaiDirectError('当前浏览器不支持解压 NAI 生图响应（需要 DecompressionStream）', { code: 'NO_INFLATER' });
}

function mimeFromFilename(name) {
    const ext = String(name || '').split('.').pop().toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    return 'image/png';
}

export async function extractFirstImageFromZip(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < 22) {
        throw new NaiDirectError('生图响应过短，不是有效的 zip 包', { code: 'BAD_ZIP' });
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // 1) 反向扫描 End Of Central Directory（0x06054b50）
    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minPos; i--) {
        if (dv.getUint32(i, true) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) {
        throw new NaiDirectError('生图响应不是有效的 zip 包（端点可能返回了非 NAI 协议内容）', { code: 'BAD_ZIP' });
    }

    // 2) 遍历中央目录
    const totalEntries = dv.getUint16(eocd + 10, true);
    let offset = dv.getUint32(eocd + 16, true);
    const entries = [];
    const decoder = new TextDecoder();
    for (let i = 0; i < totalEntries; i++) {
        if (offset + 46 > bytes.length || dv.getUint32(offset, true) !== 0x02014b50) break;
        const method = dv.getUint16(offset + 10, true);
        const compSize = dv.getUint32(offset + 20, true);
        const uncompSize = dv.getUint32(offset + 24, true);
        const nameLen = dv.getUint16(offset + 28, true);
        const extraLen = dv.getUint16(offset + 30, true);
        const commentLen = dv.getUint16(offset + 32, true);
        const localOffset = dv.getUint32(offset + 42, true);
        const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
        entries.push({ name, method, compSize, uncompSize, localOffset });
        offset += 46 + nameLen + extraLen + commentLen;
    }
    if (!entries.length) {
        throw new NaiDirectError('zip 包内没有文件条目', { code: 'BAD_ZIP' });
    }

    const pick = entries.find((e) => /\.(png|jpe?g|webp)$/i.test(e.name))
        || entries.find((e) => !e.name.endsWith('/'));
    if (!pick) {
        throw new NaiDirectError('zip 包内没有图片文件', { code: 'BAD_ZIP' });
    }

    // 3) 定位本地文件头并解压
    const lo = pick.localOffset;
    if (lo + 30 > bytes.length || dv.getUint32(lo, true) !== 0x04034b50) {
        throw new NaiDirectError('zip 文件头损坏，无法读取图片', { code: 'BAD_ZIP' });
    }
    const lNameLen = dv.getUint16(lo + 26, true);
    const lExtraLen = dv.getUint16(lo + 28, true);
    const dataStart = lo + 30 + lNameLen + lExtraLen;
    if (dataStart + pick.compSize > bytes.length) {
        throw new NaiDirectError('zip 图片数据不完整', { code: 'BAD_ZIP' });
    }
    const compressed = bytes.subarray(dataStart, dataStart + pick.compSize);

    let rawBytes;
    if (pick.method === 0) {
        rawBytes = compressed;
    } else if (pick.method === 8) {
        rawBytes = await inflateRawDeflate(compressed);
    } else {
        throw new NaiDirectError(`zip 使用了不支持的压缩方式（method=${pick.method}）`, { code: 'BAD_ZIP' });
    }
    if (!rawBytes.length) {
        throw new NaiDirectError('zip 解出的图片数据为空', { code: 'BAD_ZIP' });
    }

    return {
        base64: uint8ToBase64(rawBytes),
        bytes: rawBytes,
        mime: mimeFromFilename(pick.name),
        filename: pick.name,
    };
}

/**
 * 解析生图响应：标准 NAI 返回 zip 包（取首张图）；部分第三方端点直接返回图片字节流时也兼容。
 */
async function decodeNaiImageResponse(resp) {
    const buf = await resp.arrayBuffer();
    const contentType = String(resp.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (/^image\//i.test(contentType)) {
        const bytes = new Uint8Array(buf);
        return { base64: uint8ToBase64(bytes), bytes, mime: contentType, filename: `nai-${Date.now()}.${contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1] || 'png'}` };
    }
    return extractFirstImageFromZip(buf);
}

/* ============================================================================
 * HTTP 请求与错误处理
 * ============================================================================ */

async function readErrorBody(resp) {
    try {
        const text = (await resp.text()).trim();
        if (!text) return '';
        try {
            const json = JSON.parse(text);
            if (typeof json?.message === 'string') return json.message;
            if (typeof json?.error === 'string') return json.error;
            if (typeof json?.detail === 'string') return json.detail;
        } catch {
            // 非 JSON 错误体直接返回原文
        }
        return text;
    } catch {
        return '';
    }
}

async function toNaiHttpError(resp, label) {
    const status = resp.status;
    const detail = (await readErrorBody(resp)).slice(0, 260);
    const retryAfterMs = parseRetryAfterMs(resp.headers?.get?.('Retry-After'));
    let message;
    switch (status) {
        case 400:
            message = `${label}：请求校验失败 (400)${detail ? ` - ${detail}` : ''}`;
            break;
        case 401:
            message = `${label}：API Key 无效或已过期 (401)`;
            break;
        case 402:
            message = `${label}：需要有效订阅或点数不足 (402)${detail ? ` - ${detail}` : ''}`;
            break;
        case 403:
            message = `${label}：无权访问该端点 (403)${detail ? ` - ${detail}` : ''}`;
            break;
        case 404:
            message = `${label}：接口不存在 (404)，请检查端点地址是否正确${detail ? ` - ${detail}` : ''}`;
            break;
        case 429:
            message = `${label}：请求过于频繁 (429)，已自动退避重试仍失败，请稍后再试${detail ? ` - ${detail}` : ''}`;
            break;
        default:
            message = `${label} (${status})${detail ? `：${detail}` : ''}`;
    }
    return new NaiDirectError(message, { status, retryAfterMs });
}

async function requestWithNaiRetry(fetchImpl, url, init, { label = 'NAI 请求失败', retries = 2, signal } = {}) {
    const fetchFn = resolveFetchImpl(fetchImpl);
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        let resp;
        try {
            resp = await fetchFn(url, init);
        } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) {
                throw new NaiDirectError('请求已取消', { code: 'ABORTED' });
            }
            const networkError = new NaiDirectError(
                `${label}：网络请求失败 - ${err?.message || err}（请检查端点地址、网络代理或该站是否允许浏览器跨域 CORS）`,
                { code: 'NETWORK_ERROR' },
            );
            if (attempt < retries) {
                lastError = networkError;
                await sleep(600 * (attempt + 1), signal);
                continue;
            }
            throw networkError;
        }
        if (resp.ok) return resp;

        const httpError = await toNaiHttpError(resp, label);
        if (RETRYABLE_STATUS.has(resp.status) && attempt < retries) {
            lastError = httpError;
            const waitMs = Math.min(MAX_RETRY_AFTER_MS, httpError.retryAfterMs || 900 * (attempt + 1));
            await sleep(waitMs, signal);
            continue;
        }
        throw httpError;
    }
    throw lastError || new NaiDirectError(`${label}：未知错误`);
}

/* ============================================================================
 * 公共 API：连接测试、订阅额度、直连生图
 * ============================================================================ */

/**
 * 测试端点 & 密钥：
 * 优先 GET /ai/user/subscription 验 key；第三方站无此接口（404）时只验证地址可达。
 */
export async function testNaiConnection(config, { signal, fetchImpl } = {}) {
    const cfg = normalizeCustomNaiConfig(config);
    if (!cfg.url) throw new NaiDirectError('请先填写 NAI 端点地址', { code: 'EMPTY_URL' });
    if (!cfg.apiKey) throw new NaiDirectError('请先填写 API 密钥', { code: 'EMPTY_KEY' });

    const url = resolveNaiUrl(cfg.url, 'user/subscription');
    const fetchFn = resolveFetchImpl(fetchImpl);
    let resp;
    try {
        resp = await fetchFn(url, {
            method: 'GET',
            headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: 'application/json' },
            signal,
        });
    } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
            throw new NaiDirectError('测试已取消', { code: 'ABORTED' });
        }
        throw new NaiDirectError(
            `无法连接端点：${err?.message || err}（请检查地址、网络或该站是否允许浏览器跨域 CORS）`,
            { code: 'NETWORK_ERROR' },
        );
    }
    if (resp.status === 404) {
        return { ok: true, message: '端点地址可达，但该站未提供订阅查询接口（404）；请用「试生成一张」验证出图。' };
    }
    if (!resp.ok) {
        throw await toNaiHttpError(resp, '连接测试失败');
    }
    let data = null;
    try {
        data = await resp.json();
    } catch {
        return { ok: true, message: '端点可达（HTTP 200），但未返回标准订阅信息；请用「试生成一张」进一步验证。' };
    }
    const tier = data?.subscription?.tier ?? data?.tier;
    const active = data?.subscription?.active ?? data?.active;
    const tierName = ['Free 免费用户', 'Tablet 会员', 'Scroll 会员', 'Opus 会员'][Number(tier)] || (tier !== undefined ? `Tier ${tier}` : '订阅信息');
    const activeText = active === false ? '（订阅未激活）' : (active === true ? ' · 有效' : '');
    return { ok: true, message: `连接成功：${tierName}${activeText}`, data };
}

/** 查询订阅额度（同 testNaiConnection，但要求返回订阅 JSON；失败抛错） */
export async function queryNaiSubscription(config, { signal, fetchImpl } = {}) {
    const cfg = normalizeCustomNaiConfig(config);
    if (!cfg.url) throw new NaiDirectError('请先填写 NAI 端点地址', { code: 'EMPTY_URL' });
    if (!cfg.apiKey) throw new NaiDirectError('请先填写 API 密钥', { code: 'EMPTY_KEY' });
    const resp = await requestWithNaiRetry(
        fetchImpl,
        resolveNaiUrl(cfg.url, 'user/subscription'),
        { method: 'GET', headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: 'application/json' }, signal },
        { label: '查询额度失败', retries: 1, signal },
    );
    const data = await resp.json();
    return data;
}

/**
 * 直连生图：返回 { dataUrl, base64, mime, filename, seed, model, elapsedMs }
 * values 可传 { prompt, negativePrompt, width, height, steps, scale, sampler, noiseSchedule, seed, ... }
 */
export async function generateCustomNaiImage(config, values = {}, { signal, fetchImpl, retries = 1 } = {}) {
    const cfg = normalizeCustomNaiConfig(config);
    if (!cfg.url) throw new NaiDirectError('请先填写 NAI 端点地址', { code: 'EMPTY_URL' });
    if (!cfg.apiKey) throw new NaiDirectError('请先填写 API 密钥', { code: 'EMPTY_KEY' });

    const body = values.body || buildNaiGenerateBody({
        model: values.model || cfg.model,
        prompt: values.prompt || CUSTOM_NAI_SAMPLE_PROMPT,
        negativePrompt: values.negativePrompt ?? CUSTOM_NAI_DEFAULT_NEGATIVE,
        width: values.width,
        height: values.height,
        steps: values.steps,
        scale: values.scale,
        sampler: values.sampler,
        noiseSchedule: values.noiseSchedule,
        seed: values.seed,
        cfgRescale: values.cfgRescale,
        sm: values.sm,
        smDyn: values.smDyn,
        dynamicThresholding: values.dynamicThresholding,
        varietyBoost: values.varietyBoost,
        skipCfgAboveSigma: values.skipCfgAboveSigma,
    });

    const startedAt = Date.now();
    const resp = await requestWithNaiRetry(
        fetchImpl,
        resolveNaiUrl(cfg.url, 'generate-image'),
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cfg.apiKey}`,
                Accept: '*/*',
            },
            body: JSON.stringify(body),
            signal,
        },
        { label: '自定义 NAI 生图失败', retries, signal },
    );

    const img = await decodeNaiImageResponse(resp);
    return {
        dataUrl: `data:${img.mime};base64,${img.base64}`,
        base64: img.base64,
        mime: img.mime,
        filename: img.filename,
        seed: body.parameters?.seed,
        model: body.model,
        elapsedMs: Date.now() - startedAt,
    };
}

/* ============================================================================
 * fetch 桥接：接管智绘姬发出的全部 NAI 请求（改写到自定义端点 + 自定义密钥）
 * ============================================================================ */

const NAI_ENDPOINT_SUFFIXES = [
    { suffix: '/generate-image', path: 'generate-image' },
    { suffix: '/encode-vibe', path: 'encode-vibe' },
    { suffix: '/generate-vibe', path: 'generate-vibe' },
    { suffix: '/upscale', path: 'upscale' },
    { suffix: '/user/subscription', path: 'user/subscription' },
];

/**
 * 判断一个请求地址是否属于 NAI 协议请求。
 * 返回 { kind: 'nai', path } | { kind: 'st-proxy', path: 'generate-image' } | null
 */
export function classifyNaiRequestUrl(rawUrl, { customUrl = '', chatu8OtherSite = '', baseHref } = {}) {
    let url;
    try {
        url = new URL(String(rawUrl || ''), baseHref || 'http://localhost/');
    } catch {
        return null;
    }
    const pathname = url.pathname.replace(/\/+$/, '');

    // 酒馆后端代理入口（智绘姬 client = jiuguan 时走这里）
    if (pathname === '/api/novelai/generate-image') {
        return { kind: 'st-proxy', path: 'generate-image' };
    }

    const matched = NAI_ENDPOINT_SUFFIXES.find((item) => pathname.endsWith(item.suffix));
    if (!matched) return null;

    // 排除明显不是 NAI 的接口：只接受官方域名 / 含 /ai/ 路径 / 与自定义端点或智绘姬第三方站点同源
    const isOfficialHost = /(^|\.)novelai\.net$/i.test(url.hostname);
    const hasAiSegment = /\/ai\//i.test(pathname);
    let sameAsConfigured = false;
    for (const candidate of [customUrl, chatu8OtherSite]) {
        if (!candidate) continue;
        try {
            const u = new URL(candidate, baseHref || url.href);
            if (u.origin === url.origin) {
                sameAsConfigured = true;
                break;
            }
        } catch {
            // 忽略非法配置地址
        }
    }
    if (!isOfficialHost && !hasAiSegment && !sameAsConfigured) return null;
    return { kind: 'nai', path: matched.path };
}

function buildBearerHeaders(headersInit, apiKey, ensureJson = false) {
    const headers = new Headers(headersInit || undefined);
    headers.set('Authorization', `Bearer ${apiKey}`);
    if (!headers.has('Accept')) headers.set('Accept', '*/*');
    if (ensureJson && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return headers;
}

async function handleStProxyGenerate(input, init, cfg, rawFetch, signal) {
    let payload = null;
    try {
        if (init && typeof init.body === 'string') {
            payload = JSON.parse(init.body);
        } else if (typeof Request !== 'undefined' && input instanceof Request) {
            payload = await input.clone().json();
        }
    } catch {
        payload = null;
    }
    if (!payload || typeof payload !== 'object') {
        // 已开启自定义端点：绝不回退到酒馆后端的官方 NAI，直接返回可读错误
        return new Response(JSON.stringify({
            error: '自定义 NAI 端点已启用，但酒馆端生图请求体无法解析（不是 JSON 对象）；为防止误走官方端点，本次请求已被拦截。请把智绘姬「客户端」改为浏览器直连，或检查插件版本。',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    let body;
    try {
        body = convertStNovelAiPayloadToBody(payload);
    } catch (err) {
        console.warn('[custom-nai] 酒馆端 NAI 负载无法转换，已阻止回退官方:', err);
        return new Response(JSON.stringify({
            error: `自定义 NAI 端点已启用，但酒馆端生图负载转换失败（${err?.message || '未知错误'}）；为防止误走官方端点，本次请求已被拦截。`,
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    const resp = await requestWithNaiRetry(
        rawFetch,
        resolveNaiUrl(cfg.url, 'generate-image'),
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cfg.apiKey}`,
                Accept: '*/*',
            },
            body: JSON.stringify(body),
            signal,
        },
        { label: '自定义 NAI 直连失败（酒馆端模式）', retries: 1, signal },
    );
    const img = await decodeNaiImageResponse(resp);
    // 返回与酒馆 /api/novelai/generate-image 相同的响应结构：{ images: [base64...] }
    return new Response(JSON.stringify({ images: [img.base64] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

/**
 * 安装 fetch 桥接（全局仅安装一次，幂等）。
 * getConfig: () => 当前 customNai 配置
 * getChatu8OtherSite: () => 智绘姬当前配置的第三方站点地址（可选）
 * 返回 { installed, uninstall, rawFetch, isActive }
 */
export function installCustomNaiBridge({ getConfig, getChatu8OtherSite } = {}) {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return { installed: false, uninstall() {}, rawFetch: typeof fetch === 'function' ? fetch : null, isActive: () => false };
    }
    const existing = window.__stChatu8CustomNaiBridge;
    if (existing?.installed) {
        // 已安装：更新取值器但保留原始 fetch
        existing.getConfig = getConfig;
        existing.getChatu8OtherSite = getChatu8OtherSite;
        return existing;
    }

    // 取值器放在可变 state 中，外部更新 bridge.getConfig 后桥接立即生效
    const state = { getConfig, getChatu8OtherSite };
    const rawFetch = window.fetch.bind(window);
    let activeCount = 0;

    const wrappedFetch = async (input, init) => {
        let cfg;
        try {
            cfg = normalizeCustomNaiConfig(state.getConfig?.());
        } catch {
            cfg = null;
        }
        if (!cfg || !isCustomNaiUsable(cfg)) {
            return rawFetch(input, init);
        }

        let reqUrl = '';
        try {
            if (typeof input === 'string') reqUrl = input;
            else if (input instanceof URL) reqUrl = input.href;
            else if (input && typeof input.url === 'string') reqUrl = input.url;
        } catch {
            reqUrl = '';
        }
        if (!reqUrl) return rawFetch(input, init);

        let cls = null;
        try {
            cls = classifyNaiRequestUrl(reqUrl, {
                customUrl: cfg.url,
                chatu8OtherSite: String(state.getChatu8OtherSite?.() || ''),
                baseHref: typeof location !== 'undefined' ? location.href : undefined,
            });
        } catch {
            cls = null;
        }
        if (!cls) return rawFetch(input, init);

        activeCount++;
        try {
            if (cls.kind === 'st-proxy') {
                const proxied = await handleStProxyGenerate(input, init, cfg, rawFetch, init?.signal || (input instanceof Request ? input.signal : undefined));
                if (proxied) return proxied;
                // 兜底：接管态下任何失败都不回退到酒馆后端（防止插件的官方 NAI 配置被误用）
                return new Response(JSON.stringify({
                    error: '自定义 NAI 端点已启用，但酒馆端请求无法转为自定义端点直连；为防止误走官方端点，本次请求已被拦截。',
                }), { status: 400, headers: { 'Content-Type': 'application/json' } });
            }

            const targetUrl = resolveNaiUrl(cfg.url, cls.path);
            const isRequestObj = typeof Request !== 'undefined' && input instanceof Request;
            if (!isRequestObj) {
                const nextInit = { ...(init || {}) };
                const method = String(nextInit.method || 'GET').toUpperCase();
                nextInit.headers = buildBearerHeaders(nextInit.headers, cfg.apiKey, method !== 'GET' && method !== 'HEAD');
                return rawFetch(targetUrl, nextInit);
            }

            const method = String(init?.method || input.method || 'GET').toUpperCase();
            const headers = buildBearerHeaders(init?.headers || input.headers, cfg.apiKey, method !== 'GET' && method !== 'HEAD');
            let body;
            if (method !== 'GET' && method !== 'HEAD') {
                body = init?.body !== undefined ? init.body : await input.clone().arrayBuffer();
            }
            return rawFetch(targetUrl, {
                method,
                headers,
                body,
                signal: init?.signal || input.signal,
            });
        } catch (err) {
            console.warn('[custom-nai] 自定义 NAI 端点请求失败:', err);
            throw err;
        } finally {
            activeCount = Math.max(0, activeCount - 1);
        }
    };

    window.fetch = wrappedFetch;
    const bridge = {
        installed: true,
        rawFetch,
        get getConfig() { return state.getConfig; },
        set getConfig(fn) { state.getConfig = fn; },
        get getChatu8OtherSite() { return state.getChatu8OtherSite; },
        set getChatu8OtherSite(fn) { state.getChatu8OtherSite = fn; },
        isActive: () => activeCount > 0,
        isInstalled: () => window.fetch === wrappedFetch,
        uninstall() {
            if (window.fetch === wrappedFetch) window.fetch = rawFetch;
            if (window.__stChatu8CustomNaiBridge === bridge) {
                window.__stChatu8CustomNaiBridge = null;
            }
        },
    };
    window.__stChatu8CustomNaiBridge = bridge;
    return bridge;
}

/* ============================================================================
 * 通用卡片 UI（设置抽屉与极简面板共用）
 * ============================================================================ */

function escapeHtmlAttr(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function buildCustomNaiCardHtml(rawConfig, { context = 'lite' } = {}) {
    const cfg = normalizeCustomNaiConfig(rawConfig);
    const optionsHtml = CUSTOM_NAI_MODELS.map((m) => (
        `<option value="${escapeHtmlAttr(m.value)}" ${m.value === cfg.model ? 'selected' : ''}>${escapeHtmlAttr(m.label)}</option>`
    )).join('');
    const statusHint = cfg.enabled
        ? (cfg.url && cfg.apiKey ? '已开启：NAI 请求将改走自定义端点' : (cfg.url ? '请填写 API 密钥' : '请填写端点地址'))
        : '填写端点与密钥并开启开关后生效';
    return `
    <div class="st-chatu8-cnai ${cfg.enabled ? 'is-enabled' : ''}" data-cnai-root data-cnai-context="${escapeHtmlAttr(context)}">
        <div class="st-chatu8-cnai-head">
            <div class="st-chatu8-cnai-heading">
                <span class="st-chatu8-cnai-title">🔌 自定义 NAI 端点（端点 + 密钥直连）</span>
                <span class="st-chatu8-cnai-badge ${cfg.enabled ? 'is-on' : ''}" data-cnai-badge>${cfg.enabled ? '已启用 · 接管全部 NAI 请求' : '未启用'}</span>
            </div>
            <label class="st-chatu8-cnai-switch" title="开启后由本插件把 NAI 请求改写到自定义端点并携带自定义密钥">
                <input type="checkbox" data-cnai-field="enabled" ${cfg.enabled ? 'checked' : ''} />
                <span class="st-chatu8-cnai-track"><span class="st-chatu8-cnai-thumb"></span></span>
            </label>
        </div>
        <div class="st-chatu8-cnai-desc">
            <b>必须打开右上角开关才生效</b>：开启后，智绘姬的 <b>段落生图 / 预览立绘 / 额度查询 / Vibe 编码</b> 等全部 NAI 请求都会改走下方端点并携带下方密钥，<b>不再请求官方 <code>image.novelai.net</code></b>（优先于上方「连接密钥 / 站点」设置；无论智绘姬当前是「浏览器直连」还是「酒馆端」均生效；自定义端点失败时也只报错，不会自动回退官方）。关闭开关时仍按智绘姬原有设置走官方或第三方站点。端点可填反代根地址，或完整 <code>…/ai/generate-image</code> 地址。
        </div>
        <div class="st-chatu8-cnai-grid">
            <label class="st-chatu8-cnai-field st-chatu8-cnai-full">
                <span>端点地址</span>
                <input type="text" data-cnai-field="url" value="${escapeHtmlAttr(cfg.url)}" placeholder="https://api.example.com 或 https://api.example.com/ai/generate-image" spellcheck="false" autocomplete="off" />
            </label>
            <label class="st-chatu8-cnai-field">
                <span>API 密钥（Bearer Token）</span>
                <div class="st-chatu8-cnai-keyrow">
                    <input type="password" data-cnai-field="apiKey" value="${escapeHtmlAttr(cfg.apiKey)}" placeholder="pst-... 或该站点发放的密钥" spellcheck="false" autocomplete="off" />
                    <button type="button" class="st-chatu8-cnai-mini" data-cnai-action="toggle-key">显示</button>
                </div>
            </label>
            <label class="st-chatu8-cnai-field">
                <span>试生成模型（仅用于下方测试出图）</span>
                <select data-cnai-field="model">${optionsHtml}</select>
            </label>
        </div>
        <div class="st-chatu8-cnai-actions">
            <button type="button" class="st-chatu8-cnai-btn" data-cnai-action="test">测试连接</button>
            <button type="button" class="st-chatu8-cnai-btn primary" data-cnai-action="sample">试生成一张</button>
            <span class="st-chatu8-cnai-msg" data-cnai-msg data-state="">${escapeHtmlAttr(statusHint)}</span>
        </div>
        <div class="st-chatu8-cnai-preview" data-cnai-preview hidden></div>
    </div>`;
}

/**
 * 绑定卡片交互：
 * - 字段变化 → onChange(nextConfig)
 * - 测试连接 / 试生成一张 → 使用当前表单值直接调用自定义端点
 */
export function bindCustomNaiCard(root, { getConfig, onChange, fetchImpl } = {}) {
    const host = root?.matches?.('[data-cnai-root]') ? root : root?.querySelector?.('[data-cnai-root]');
    if (!host) return;
    const field = (name) => host.querySelector(`[data-cnai-field="${name}"]`);
    const badge = host.querySelector('[data-cnai-badge]');
    const msgEl = host.querySelector('[data-cnai-msg]');
    const previewEl = host.querySelector('[data-cnai-preview]');
    const testBtn = host.querySelector('[data-cnai-action="test"]');
    const sampleBtn = host.querySelector('[data-cnai-action="sample"]');
    const toggleKeyBtn = host.querySelector('[data-cnai-action="toggle-key"]');

    const baseConfig = () => normalizeCustomNaiConfig(getConfig?.());
    const readForm = () => normalizeCustomNaiConfig({
        ...baseConfig(),
        enabled: Boolean(field('enabled')?.checked),
        url: field('url')?.value,
        apiKey: field('apiKey')?.value,
        model: field('model')?.value,
    });

    const setMsg = (text, state = '') => {
        if (!msgEl) return;
        msgEl.textContent = text;
        msgEl.dataset.state = state;
    };

    const paintState = (cfg) => {
        host.classList.toggle('is-enabled', cfg.enabled);
        if (badge) {
            badge.textContent = cfg.enabled ? '已启用 · 接管全部 NAI 请求' : '未启用';
            badge.classList.toggle('is-on', cfg.enabled);
        }
    };

    const emit = async () => {
        const next = readForm();
        paintState(next);
        if (!next.enabled) {
            setMsg(next.url && next.apiKey ? '已填写端点与密钥，打开开关后生效' : '填写端点与密钥并开启开关后生效');
        } else if (!next.url) {
            setMsg('请填写端点地址', 'warn');
        } else if (!next.apiKey) {
            setMsg('请填写 API 密钥', 'warn');
        } else {
            setMsg('已开启：NAI 请求将改走自定义端点', 'ok');
        }
        try {
            await onChange?.(next);
        } catch (err) {
            console.warn('[custom-nai] 保存自定义 NAI 配置失败:', err);
        }
    };

    ['enabled', 'url', 'apiKey', 'model'].forEach((name) => {
        const el = field(name);
        if (!el) return;
        const isToggleOrSelect = el.type === 'checkbox' || el.tagName === 'SELECT';
        el.addEventListener(isToggleOrSelect ? 'change' : 'input', emit);
        if (el.type === 'checkbox') el.addEventListener('change', () => paintState(readForm()));
    });

    toggleKeyBtn?.addEventListener('click', () => {
        const input = field('apiKey');
        if (!input) return;
        input.type = input.type === 'password' ? 'text' : 'password';
        toggleKeyBtn.textContent = input.type === 'password' ? '显示' : '隐藏';
    });

    const ensureUsable = (cfg) => {
        if (!cfg.url) { setMsg('请先填写端点地址', 'warn'); return false; }
        if (!cfg.apiKey) { setMsg('请先填写 API 密钥', 'warn'); return false; }
        return true;
    };

    testBtn?.addEventListener('click', async () => {
        const cfg = readForm();
        if (!ensureUsable(cfg)) return;
        const prevText = testBtn.textContent;
        testBtn.disabled = true;
        testBtn.textContent = '测试中...';
        setMsg('正在测试连接（GET /ai/user/subscription）...');
        try {
            const res = await testNaiConnection(cfg, { fetchImpl });
            setMsg(`✅ ${res.message}`, 'ok');
        } catch (err) {
            setMsg(`❌ ${err?.message || String(err)}`, 'err');
        } finally {
            testBtn.disabled = false;
            testBtn.textContent = prevText;
        }
    });

    sampleBtn?.addEventListener('click', async () => {
        const cfg = readForm();
        if (!ensureUsable(cfg)) return;
        const prevText = sampleBtn.textContent;
        sampleBtn.disabled = true;
        sampleBtn.textContent = '生成中...';
        setMsg('正在通过自定义端点试生成一张（可能需要 10~40 秒）...');
        try {
            const result = await generateCustomNaiImage(cfg, {
                model: cfg.model,
                prompt: CUSTOM_NAI_SAMPLE_PROMPT,
                negativePrompt: CUSTOM_NAI_DEFAULT_NEGATIVE,
                width: 832,
                height: 1216,
            }, { fetchImpl });
            setMsg(`✅ 试生成成功：模型 ${result.model} · 种子 ${result.seed} · 耗时 ${(result.elapsedMs / 1000).toFixed(1)} 秒`, 'ok');
            if (previewEl) {
                previewEl.hidden = false;
                previewEl.innerHTML = `
                    <img src="${result.dataUrl}" alt="自定义 NAI 端点试生成结果" />
                    <div class="st-chatu8-cnai-preview-meta">
                        <span>模型：${escapeHtmlAttr(result.model)}</span>
                        <span>种子：${escapeHtmlAttr(result.seed)}</span>
                        <span>耗时：${(result.elapsedMs / 1000).toFixed(1)}s</span>
                        <a href="${result.dataUrl}" download="custom-nai-test-${escapeHtmlAttr(result.seed)}.png">下载图片</a>
                    </div>`;
            }
        } catch (err) {
            setMsg(`❌ ${err?.message || String(err)}`, 'err');
        } finally {
            sampleBtn.disabled = false;
            sampleBtn.textContent = prevText;
        }
    });
}
