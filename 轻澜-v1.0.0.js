/*!
 * @name 轻澜聚合音源 (QingLan)
 * @description 熔断调度 + 分层竞速：12 个健康池，首包更快，死池零浪费
 * @version 1.0.0
 * @author 轻澜
 * @homepage https://github.com/your-repo/QingLan
 * @update 2026-12-06
 * @tx_cookie  null
 * @wy_cookie  null
 *
 * 配置说明（可选，不配置也能用基础音质）：
 *   @tx_cookie  填写 QQ 音乐 Cookie（y.qq.com 的 uin/skey 等），解锁 QQ 臻品/全景声/母带
 *   @wy_cookie  填写网易云 Cookie（MUSIC_U 等），解锁网易云 hires/全景声/超损
 *   Cookie 仅在本机脚本内使用，绝不外发、绝不写日志。
 *
 * 架构：L0 注册表 / L1 适配器 / L2 熔断健康层 / L3 分层竞速 / L4 决策(协商+缓存) / L5 入口
 * 设计依据：《轻澜设计稿 v1.0》；协议实现移植自已审计的星澜 v4.0.1（MIT）。
 */

// ==================== 0. 沙箱环境（防御式，任何缺失都不允许中断初始化） ====================
const LX = (typeof globalThis !== 'undefined' && globalThis.lx) || {}
const EVENT_NAMES = LX.EVENT_NAMES || {}
const lxRequest = LX.request
const lxOn = LX.on
const lxSend = LX.send
const LX_UTILS = LX.utils || {}
const LX_VERSION = LX.version
const CURRENT_SCRIPT_INFO = LX.currentScriptInfo || {}

// ==================== 1. 日志与基础工具 ====================
const LOG_DEBUG = false
const DEBUGLog = function () {
  if (!LOG_DEBUG) return
  try { console.log.apply(console, arguments) } catch (e) {}
}

const isBufferLike = function (obj) {
  if (!obj || typeof obj !== 'object') return false
  if (typeof Buffer !== 'undefined' && typeof Buffer.isBuffer === 'function' && Buffer.isBuffer(obj)) return true
  return typeof obj.constructor === 'function' && obj.constructor.name === 'Buffer'
}

const parseBody = function (body) {
  if (body == null) return body
  const tryJson = function (str) {
    if (typeof str !== 'string') return str
    const t = str.trim()
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try { return JSON.parse(t) } catch (e) { return str }
    }
    return str
  }
  if (typeof body === 'string') return tryJson(body)
  if (isBufferLike(body)) {
    try {
      const text = LX_UTILS.buffer && LX_UTILS.buffer.bufToString
        ? LX_UTILS.buffer.bufToString(body, 'utf-8')
        : (typeof Buffer !== 'undefined' ? Buffer.from(body).toString('utf-8') : String(body))
      return tryJson(text)
    } catch (e) { return body }
  }
  return body
}

const normalizeOptions = function (options) {
  const opts = Object.assign({}, options)
  if (opts.body != null && typeof opts.body === 'object' && !isBufferLike(opts.body)) {
    opts.body = JSON.stringify(opts.body)
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {})
  }
  return opts
}

/**
 * 带取消能力的请求封装。
 * bag: 可选的请求上下文 { cancels: [] }，登记取消句柄，竞速落败时统一中止。
 * 返回 { statusCode, headers, body(已解析) }；网络层错误一律抛 QLError('NETWORK')（见第 4 节，前向引用安全：函数体延迟执行）。
 */
const httpFetch = function (url, options, bag) {
  const opts = options || {}
  const timeout = opts.timeout || 8000
  return new Promise(function (resolve, reject) {
    if (typeof lxRequest !== 'function') return reject(makeError('NETWORK', '沙箱缺少 request API'))
    let settled = false
    let cancelFn = null
    const timer = setTimeout(function () {
      if (settled) return
      settled = true
      try { if (typeof cancelFn === 'function') cancelFn() } catch (e) {}
      reject(makeError('NETWORK', '请求超时 ' + timeout + 'ms'))
    }, timeout)
    try {
      cancelFn = lxRequest(url, Object.assign({}, normalizeOptions(opts), { timeout: timeout }), function (err, r) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (bag && Array.isArray(bag.cancels)) {
          const ix = bag.cancels.indexOf(cancelFn)
          if (ix >= 0) bag.cancels.splice(ix, 1)
        }
        if (err) return reject(makeError('NETWORK', String((err && err.message) || err)))
        resolve({ body: parseBody(r.body), statusCode: r.statusCode, headers: r.headers || {} })
      })
    } catch (e) {
      if (!settled) { settled = true; clearTimeout(timer); reject(makeError('NETWORK', String(e && e.message || e))) }
      return
    }
    if (bag && Array.isArray(bag.cancels) && typeof cancelFn === 'function') bag.cancels.push(cancelFn)
  })
}

const randomGuid = function () {
  const hex = '0123456789abcdef'
  let guid = ''
  for (let i = 0; i < 32; i++) guid += hex[Math.floor(Math.random() * 16)]
  return guid
}

const genRequestId = function () {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let suffix = ''
  for (let i = 0; i < 10; i++) suffix += chars[Math.floor(Math.random() * chars.length)]
  return 'qm-muwat0on-' + suffix
}

const extractUrl = function (obj, paths) {
  const candidates = []
  for (const path of paths) {
    let val = obj
    for (const key of path) {
      if (val == null) { val = undefined; break }
      val = val[key]
    }
    if (Array.isArray(val)) candidates.push.apply(candidates, val)
    else if (val != null) candidates.push(val)
  }
  for (const val of candidates) {
    if (typeof val !== 'string') continue
    if (val.startsWith('http://') || val.startsWith('https://')) return val
    if (val.startsWith('//')) return 'https:' + val
  }
  return ''
}

const isHttpUrl = function (u) {
  return typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://'))
}

const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

// ==================== 2. 加密库（全部纯 JS，不依赖宿主 crypto；utils 可用时优先） ====================

const utf8Encode = function (str) {
  const bytes = []
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
        i++
      }
    }
    if (code < 0x80) bytes.push(code)
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63))
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
  }
  return new Uint8Array(bytes)
}

const u8ToHex = function (bytes, upper) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2)
  return upper ? out.toUpperCase() : out
}

const hexDecode = function (hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

const base64Encode = function (bytes) {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += b64[b0 >> 2]
    out += b64[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? b64[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? b64[b2 & 63] : '='
  }
  return out
}

const base64Decode = function (str) {
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const map = {}
  for (let i = 0; i < b64.length; i++) map[b64[i]] = i
  str = str.replace(/=+$/, '')
  const out = []
  let buffer = 0, bits = 0
  for (let i = 0; i < str.length; i++) {
    const v = map[str[i]]
    if (v === undefined) continue
    buffer = (buffer << 6) | v
    bits += 6
    if (bits >= 8) { bits -= 8; out.push((buffer >> bits) & 0xff) }
  }
  return new Uint8Array(out)
}

// ---- MD5（纯 JS，输入 string，输出 hex 小写）----
const md5Pure = function (str) {
  const bytes = utf8Encode(str)
  const rl = function (n, c) { return ((n << c) | (n >>> (32 - c))) & 0xffffffff }
  const add = function (a, b) { return (a + b) & 0xffffffff }
  const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21]
  const K = new Array(64)
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000)
  const bitLen = bytes.length * 8
  const padded = new Uint8Array((((bytes.length + 8) >> 6) << 6) + 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const dv = new DataView(padded.buffer)
  dv.setUint32(padded.length - 8, bitLen >>> 0, true)                    // 长度低 32 位（小端在前）
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 0x100000000), true) // 长度高 32 位
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476
  for (let i = 0; i < padded.length; i += 64) {
    const M = new Array(16)
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(i + j * 4, true)
    let A = a0, B = b0, C = c0, D = d0
    for (let j = 0; j < 64; j++) {
      let F, g
      if (j < 16) { F = (B & C) | (~B & D); g = j }
      else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16 }
      else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16 }
      else { F = C ^ (B | ~D); g = (7 * j) % 16 }
      F = add(add(add(F, A), K[j]), M[g])
      const temp = D
      D = C; C = B
      B = add(B, rl(F, S[j]))
      A = temp
    }
    a0 = add(a0, A); b0 = add(b0, B); c0 = add(c0, C); d0 = add(d0, D)
  }
  const words = [a0, b0, c0, d0]
  const out = new Uint8Array(16)
  for (let w = 0; w < 4; w++) {
    out[w * 4] = words[w] & 0xff
    out[w * 4 + 1] = (words[w] >>> 8) & 0xff
    out[w * 4 + 2] = (words[w] >>> 16) & 0xff
    out[w * 4 + 3] = (words[w] >>> 24) & 0xff
  }
  return u8ToHex(out, false)
}

const md5 = function (str) {
  try {
    if (LX_UTILS.crypto && typeof LX_UTILS.crypto.md5 === 'function') return LX_UTILS.crypto.md5(str)
  } catch (e) {}
  return md5Pure(str)
}

// ---- AES-128-ECB（纯 JS，PKCS#7 填充，输出大写 HEX；用于网易云 eapi）----
const aesTables = (function () {
  const exp = new Uint8Array(256)
  const log = new Uint8Array(256)
  let x = 1
  for (let i = 0; i < 255; i++) {
    exp[i] = x
    log[x] = i
    const xt = ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff
    x = (xt ^ x) & 0xff
  }
  const sbox = new Uint8Array(256)
  for (let i = 0; i < 256; i++) {
    const inv = i === 0 ? 0 : exp[255 - log[i]]
    // 标准仿射变换: b ^ rotl(b,1) ^ rotl(b,2) ^ rotl(b,3) ^ rotl(b,4) ^ 0x63
    let r = inv, acc = inv
    for (let k = 1; k <= 4; k++) { r = ((r << 1) | (r >>> 7)) & 0xff; acc ^= r }
    sbox[i] = (acc ^ 0x63) & 0xff
  }
  return { sbox: sbox }
})()

const gmul = function (a, b) {
  let r = 0
  for (let i = 0; i < 8; i++) {
    if (b & 1) r ^= a
    const hi = a & 0x80
    a = (a << 1) & 0xff
    if (hi) a ^= 0x1b
    b >>>= 1
  }
  return r
}

const aes128Expand = function (key) {
  const sbox = aesTables.sbox
  const w = new Uint32Array(44)
  for (let i = 0; i < 4; i++) w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0
  const rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d]
  for (let i = 4; i < 44; i++) {
    let t = w[i - 1]
    if (i % 4 === 0) {
      t = ((t << 8) | (t >>> 24)) >>> 0
      t = ((sbox[(t >>> 24) & 0xff] << 24) | (sbox[(t >>> 16) & 0xff] << 16) | (sbox[(t >>> 8) & 0xff] << 8) | sbox[t & 0xff]) >>> 0
      t = (t ^ (rcon[((i / 4) - 1) % rcon.length] << 24)) >>> 0
    }
    w[i] = (w[i - 4] ^ t) >>> 0
  }
  return w
}

const aesEncryptBlock = function (w, s) {
  const sbox = aesTables.sbox
  const addRoundKey = function (rnd) {
    for (let c = 0; c < 4; c++) {
      const t = w[rnd * 4 + c]
      s[4 * c] ^= (t >>> 24) & 0xff
      s[4 * c + 1] ^= (t >>> 16) & 0xff
      s[4 * c + 2] ^= (t >>> 8) & 0xff
      s[4 * c + 3] ^= t & 0xff
    }
  }
  addRoundKey(0)
  for (let rnd = 1; rnd <= 10; rnd++) {
    for (let i = 0; i < 16; i++) s[i] = sbox[s[i]]
    const t = Uint8Array.from(s)
    for (let r = 1; r < 4; r++) for (let c = 0; c < 4; c++) s[4 * c + r] = t[4 * ((c + r) % 4) + r]
    if (rnd !== 10) {
      for (let c = 0; c < 4; c++) {
        const a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3]
        s[4 * c] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3
        s[4 * c + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3
        s[4 * c + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3)
        s[4 * c + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2)
      }
    }
    addRoundKey(rnd)
  }
  return s
}

const aesEcbEncryptHexUpper = function (text, keyStr) {
  const data = utf8Encode(text)
  const key = utf8Encode(keyStr)
  const pad = 16 - (data.length % 16)
  const padded = new Uint8Array(data.length + pad)
  padded.set(data)
  padded.fill(pad, data.length)
  const w = aes128Expand(key)
  const out = new Uint8Array(padded.length)
  const blk = new Uint8Array(16)
  for (let i = 0; i < padded.length; i += 16) {
    blk.set(padded.subarray(i, i + 16))
    out.set(aesEncryptBlock(w, blk), i)
  }
  return u8ToHex(out, true)
}

// 网易云 eapi 加密（协议移植自星澜 v4.0.1，已验证；utils 优先，纯 JS 兜底）
const wyEapi = function (url, object) {
  const eapiKey = 'e82ckenh8dichen8'
  const text = typeof object === 'object' ? JSON.stringify(object) : object
  const digest = md5('nobody' + url + 'use' + text + 'md5forencrypt')
  const data = url + '-36cd479b6b5-' + text + '-36cd479b6b5-' + digest
  let hex = ''
  try {
    if (LX_UTILS.crypto && typeof LX_UTILS.crypto.aesEncrypt === 'function') {
      let mode = 'aes-128-ecb'
      if (!LX_VERSION) mode = mode.split('-').pop()
      const buf = LX_UTILS.crypto.aesEncrypt(data, mode, eapiKey, '')
      if (LX_UTILS.buffer && typeof LX_UTILS.buffer.bufToString === 'function') hex = LX_UTILS.buffer.bufToString(buf, 'hex')
      else hex = u8ToHex(new Uint8Array(buf), false)
    }
  } catch (e) { hex = '' }
  if (!hex) hex = aesEcbEncryptHexUpper(data, eapiKey)
  return { params: String(hex).toUpperCase() }
}

// ---- SHA-256（纯 JS，输入 Uint8Array，输出 hex）----
const sha256Bytes = function (bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  const l = bytes.length
  const bitLen = l * 8
  const padded = new Uint8Array((((l + 8) >> 6) << 6) + 64)
  padded.set(bytes)
  padded[l] = 0x80
  const dv = new DataView(padded.buffer)
  dv.setUint32(padded.length - 4, bitLen >>> 0, false)
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false)
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const w = new Array(64)
  const rotr = function (x, n) { return (x >>> n) | (x << (32 - n)) }
  for (let i = 0; i < padded.length; i += 64) {
    for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4, false)
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3)
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10)
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + K[t] + w[t]) | 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) | 0
      h = g; g = f; f = e; e = (d + temp1) | 0
      d = c; c = b; b = a; a = (temp1 + temp2) | 0
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0
  }
  const toHex = function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8) }
  return toHex(h0) + toHex(h1) + toHex(h2) + toHex(h3) + toHex(h4) + toHex(h5) + toHex(h6) + toHex(h7)
}

const hmacSha256Hex = function (key, msg) {
  const k = key.length > 64 ? hexDecode(sha256Bytes(key)) : key
  const ipad = new Uint8Array(64)
  const opad = new Uint8Array(64)
  for (let i = 0; i < 64; i++) { ipad[i] = 0x36; opad[i] = 0x5c }
  for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i] }
  const inner = new Uint8Array(ipad.length + msg.length)
  inner.set(ipad)
  inner.set(msg, ipad.length)
  const outer = new Uint8Array(opad.length + 32)
  outer.set(opad)
  outer.set(hexDecode(sha256Bytes(inner)), opad.length)
  return sha256Bytes(outer)
}

// ---- baimusic 魔改 AES + RC4（协议移植自星澜 v4.0.1，密钥与 SBOX 交换表已验证）----
const MAGIC_SBOX = [
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]

const buildMagicSbox = function () {
  const s = MAGIC_SBOX.slice()
  const swaps = [[0, 99], [82, 120], [160, 224], [27, 212]]
  for (const [a, b] of swaps) { const t = s[a]; s[a] = s[b]; s[b] = t }
  return s
}

const BAIMUSIC_REQ_KEY = new Uint8Array([0x4b, 0x72, 0x9a, 0xf3, 0x1d, 0x88, 0xc5, 0x07, 0xbe, 0x34, 0x61, 0xaa, 0x09, 0x55, 0xe2, 0x7c])
const BAIMUSIC_REQ_IV = new Uint8Array([0x3f, 0x91, 0x6d, 0x04, 0xba, 0x27, 0xcc, 0x58, 0x14, 0xf9, 0x8b, 0xe0, 0x72, 0x4a, 0xd6, 0x01])
const BAIMUSIC_RESP_KEY = new Uint8Array([0x9c, 0x4e, 0x71, 0xb2, 0xda, 0x38, 0x06, 0xf5, 0x83, 0xcc, 0x1a, 0x47, 0x29, 0xe8, 0x5d, 0xbf])
const BAIMUSIC_HMAC_KEY = new Uint8Array([0x5a, 0x1f, 0x8e, 0x3c, 0xb7, 0x92, 0x64, 0x0d, 0xfa, 0x48, 0x15, 0x7b, 0xe3, 0xc9, 0x2a, 0x86])

const magicAesEncrypt = function (plaintext) {
  const bytes = utf8Encode(plaintext)
  const padLen = 16 - (bytes.length % 16)
  const padByte = padLen ^ 90
  const padded = new Uint8Array(bytes.length + padLen)
  padded.set(bytes)
  for (let i = bytes.length; i < padded.length; i++) padded[i] = padByte
  const sbox = buildMagicSbox()
  const key = BAIMUSIC_REQ_KEY
  const iv = BAIMUSIC_REQ_IV.slice()
  const out = new Uint8Array(padded.length)
  for (let i = 0; i < padded.length; i += 16) {
    const block = new Array(16)
    for (let j = 0; j < 16; j++) block[j] = (padded[i + j] & 0xff) ^ iv[j]
    for (let j = 0; j < 16; j++) block[j] = sbox[block[j]]
    for (let j = 0; j < 16; j++) block[j] = block[j] ^ key[j]
    const shifted = new Array(16)
    for (let r = 0; r < 4; r++)
      for (let c = 0; c < 4; c++)
        shifted[r * 4 + c] = block[r * 4 + ((c + r) % 4)]
    for (let j = 0; j < 16; j++) { out[i + j] = shifted[j]; iv[j] = shifted[j] }
  }
  return base64Encode(out)
}

const rc4Decrypt = function (b64) {
  const data = base64Decode(b64)
  const key = BAIMUSIC_RESP_KEY
  const s = new Array(256)
  for (let i = 0; i < 256; i++) s[i] = i
  let j = 0
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff
    const t = s[i]; s[i] = s[j]; s[j] = t
  }
  const out = new Uint8Array(data.length)
  let i = 0; j = 0
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff
    j = (j + s[i]) & 0xff
    const t = s[i]; s[i] = s[j]; s[j] = t
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff]
  }
  let result = ''
  for (let ci = 0; ci < out.length;) {
    const b = out[ci]
    if (b < 0x80) { result += String.fromCharCode(b); ci++ }
    else if (b >= 0xc0 && b < 0xe0) { result += String.fromCharCode(((b & 31) << 6) | (out[ci + 1] & 63)); ci += 2 }
    else if (b >= 0xe0 && b < 0xf0) { result += String.fromCharCode(((b & 15) << 12) | ((out[ci + 1] & 63) << 6) | (out[ci + 2] & 63)); ci += 3 }
    else {
      const cp = ((b & 7) << 18) | ((out[ci + 1] & 63) << 12) | ((out[ci + 2] & 63) << 6) | (out[ci + 3] & 63)
      result += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff))
      ci += 4
    }
  }
  return result
}
// ==================== 3. 配置：Cookie 与常量（防御式解析，任何异常都不中断初始化） ====================
let TX_COOKIE = ''
let WY_COOKIE = ''
let UPDATE_URL = ''
let HAS_TX_COOKIE = false
let HAS_WY_COOKIE = false
try {
  const rawScript = CURRENT_SCRIPT_INFO.rawScript || ''
  const commentMatch = /^\/\*![\s\S]*?\*\//.exec(rawScript)
  if (commentMatch) {
    const comment = commentMatch[0]
    const pick = function (key) {
      const m = new RegExp('\\*\\s*@' + key + '\\s+(.+)').exec(comment)
      const val = m && m[1] ? m[1].trim() : ''
      return (!val || val === 'null') ? '' : val
    }
    TX_COOKIE = pick('tx_cookie')
    WY_COOKIE = pick('wy_cookie')
    UPDATE_URL = pick('update_url')
    // 更新地址必须为用户可控的 http(s) 地址（设计稿 §8：不内置任何统计上报）
    if (UPDATE_URL && !/^https?:\/\//i.test(UPDATE_URL)) UPDATE_URL = ''
  }
  HAS_TX_COOKIE = !!TX_COOKIE
  HAS_WY_COOKIE = !!WY_COOKIE
} catch (e) {
  try { console.log('[轻澜] Cookie 解析失败，以匿名模式运行: ' + (e && e.message)) } catch (e2) {}
}

// 云记（海堂）双线路
const HTS_MAIN = 'https://musicserver.haitangw.cc/v1/'
const HTS_BAK = 'https://qt.haitangw.net/v1/'
const HTS_UA = 'Mozilla/5.0 (Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'

const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.5 Safari/537.36'
const UA_AND = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.114 Mobile Safari/537.36'
const UA_WY_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/2.10.2.200154'

// ==================== 4. 错误分类学（设计稿 §3.5） ====================
// NOTFOUND  内容问题（歌曲不存在/无版权）→ 权威源触发短路
// QUALITY   音质不可用 → 同后端降档重试
// AUTH      凭证问题（VIP/卡密/Cookie）→ 不熔断，跳档
// QUOTA     限流/配额（429）→ 冷却 30 分钟
// NETWORK   网络故障 → 计入熔断
// PROTOCOL  响应结构变更 → 冷却 + 日志高亮（提醒维护者）
function makeError(type, msg) {
  const err = new Error(msg || type)
  err.qinglanType = type
  return err
}

const asQLError = function (e) {
  if (e && e.qinglanType) return e
  return makeError('NETWORK', String((e && e.message) || e))
}

// 从 HTTP 状态码与响应体推断错误类型（适配器兜底分类）
const classifyHttp = function (statusCode, body, backendName) {
  const name = backendName || ''
  if (statusCode === 429) return makeError('QUOTA', name + ': HTTP 429')
  if (statusCode === 404) return makeError('NOTFOUND', name + ': HTTP 404')
  if (statusCode === 401 || statusCode === 403) return makeError('AUTH', name + ': HTTP ' + statusCode)
  if (statusCode >= 500) return makeError('NETWORK', name + ': HTTP ' + statusCode)
  let msg = ''
  try { msg = typeof body === 'string' ? body : JSON.stringify(body || '') } catch (e) { msg = '' }
  msg = String(msg).slice(0, 300)
  if (/429|too ?many|频率|已用完|限额|排队|繁忙/i.test(msg)) return makeError('QUOTA', name + ': ' + msg)
  if (/卡密|VIP|会员|授权|试听|login|cookie/i.test(msg)) return makeError('AUTH', name + ': ' + msg)
  if (/不存在|无版权|下架|not ?found|无数据|未找到/i.test(msg)) return makeError('NOTFOUND', name + ': ' + msg)
  if (/音质|quality|level/i.test(msg)) return makeError('QUALITY', name + ': ' + msg)
  // 2xx 但结构不符：HTML → 协议变更信号（挑战页/站点被撤）；否则按音质不可用处理（触发降档，不误熔断）
  if (statusCode >= 200 && statusCode < 300) {
    if (/<!doctype\s+html|<html[\s>]/i.test(msg)) return makeError('PROTOCOL', name + ': 收到HTML页面（疑似挑战页/站点变更）')
    return makeError('QUALITY', name + ': ' + msg.slice(0, 120))
  }
  return makeError('NETWORK', name + ': HTTP ' + statusCode + ' ' + msg.slice(0, 120))
}

// ==================== 5. 健康层：熔断器（设计稿 §3.3） ====================
// healthy --1次失败--> suspect(降权出场) --再失败--> cooling(摘除, 指数冷却)
// QUOTA → 直接 cooling 30min；AUTH/NOTFOUND 属内容/凭证问题，不计入熔断
const Health = (function () {
  const states = {}
  const COOL_BASE = 5 * 60 * 1000
  const COOL_MAX = 30 * 60 * 1000
  const QUOTA_COOL = 30 * 60 * 1000
  const get = function (id) {
    if (!states[id]) states[id] = { fails: 0, coolUntil: 0, coolLevel: 0, ewmaMs: 0, okCount: 0, failCount: 0 }
    return states[id]
  }
  return {
    available: function (id) {
      const s = get(id)
      const now = Date.now()
      if (s.coolUntil > now) return false
      if (s.coolUntil && s.coolUntil <= now && s.fails >= 2) {
        // 冷却期满 → 放行一次探测（再失败则按更长周期冷却）
        s.fails = 1
        s.coolUntil = 0
        DEBUGLog('[熔断] ' + id + ' 冷却结束，放行探测')
      }
      return true
    },
    record: function (id, ok, ms, type) {
      const s = get(id)
      if (ms > 0) s.ewmaMs = s.ewmaMs ? Math.round(s.ewmaMs * 0.7 + ms * 0.3) : ms
      if (ok) {
        s.fails = 0
        s.coolUntil = 0
        s.coolLevel = 0
        s.okCount++
        return
      }
      s.failCount++
      if (type === 'AUTH' || type === 'NOTFOUND' || type === 'QUALITY') return // 内容/凭证/档位问题，不计入熔断
      if (type === 'QUOTA') {
        s.coolUntil = Date.now() + QUOTA_COOL
        s.coolLevel = 0
        try { console.log('[轻澜][熔断] ' + id + ' 配额限制，冷却 30min') } catch (e) {}
        return
      }
      s.fails++
      if (s.fails >= 2) {
        const cool = Math.min(COOL_BASE * Math.pow(2, s.coolLevel), COOL_MAX)
        s.coolUntil = Date.now() + cool
        s.coolLevel = Math.min(s.coolLevel + 1, 3)
        try { console.log('[轻澜][熔断] ' + id + ' 摘除 ' + Math.round(cool / 60000) + 'min (type=' + type + ')') } catch (e) {}
        if (type === 'PROTOCOL') {
          try { console.warn('[轻澜][PROTOCOL] ' + id + ' 响应结构可能已变更，请检查适配器') } catch (e2) {}
        }
      }
    },
    // 出场排序分：延迟越低分越高；suspect 降权
    score: function (id) {
      const s = get(id)
      if (s.coolUntil > Date.now()) return -Infinity
      let sc = 2000 - Math.min(s.ewmaMs || 600, 3000)
      if (s.fails >= 1) sc -= 400
      return sc
    },
    snapshot: function () {
      const out = {}
      for (const id in states) out[id] = { fails: states[id].fails, cooling: states[id].coolUntil > Date.now(), ewmaMs: states[id].ewmaMs }
      return out
    },
  }
})()

// ==================== 6. 缓存 / singleflight / 限流（设计稿 §3.4） ====================
const TTL = { short: 15 * 60 * 1000, medium: 40 * 60 * 1000, long: 2 * 60 * 60 * 1000 }
const URL_CACHE = new Map()   // key -> { url, expire, backend, quality }
const INFLIGHT = new Map()    // key -> Promise（同曲并发合流）
const REFRESHING = new Set()  // 后台续期去重

const cacheGet = function (key) {
  const e = URL_CACHE.get(key)
  if (!e) return null
  if (e.expire <= Date.now()) { URL_CACHE.delete(key); return null }
  return e
}

const cacheSet = function (key, url, backend, quality, ttlClass) {
  if (URL_CACHE.size >= 500) {
    // 粗略 LRU：删最过期的一条
    let oldestKey = null, oldestExpire = Infinity
    for (const [k, v] of URL_CACHE) { if (v.expire < oldestExpire) { oldestExpire = v.expire; oldestKey = k } }
    if (oldestKey) URL_CACHE.delete(oldestKey)
  }
  URL_CACHE.set(key, { url: url, expire: Date.now() + (TTL[ttlClass] || TTL.short), backend: backend, quality: quality })
}

// 每后端令牌桶：默认 3 次/秒，超出短暂排队（最多 1.2s），避免撞墙 429
const RATE_MAX = 3
const RATE_WINDOW = 1000
const rateWindows = {}
const acquireRateSlot = async function (id) {
  const arr = rateWindows[id] || (rateWindows[id] = [])
  for (;;) {
    const now = Date.now()
    while (arr.length && now - arr[0] >= RATE_WINDOW) arr.shift()
    if (arr.length < RATE_MAX) { arr.push(now); return }
    const wait = RATE_WINDOW - (now - arr[0]) + 10
    if (wait > 1200) { arr.push(now); return } // 软上限：不无限排队
    DEBUGLog('[限流] ' + id + ' 等待 ' + wait + 'ms')
    await sleep(wait)
  }
}

// ==================== 7. 音质协商（设计稿 §3.4 / §5.1） ====================
// 对外仅声明洛雪官方 4 档；内部展开为平台降档链，flac24bit 自动向上探最高档
const DECLARED_QUALITIES = ['128k', '320k', 'flac', 'flac24bit']

const PLATFORM_ORDER = {
  tx: ['master', 'atmos_plus', 'atmos', 'flac24bit', 'hires', 'flac', '320k', '128k'],
  wy: ['master', 'atmos', 'flac24bit', 'hires', 'flac', '320k', '128k'],
  kw: ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '128k'],
  kg: ['master', 'atmos', 'flac24bit', 'hires', 'flac', '320k', '128k'],
  mg: ['master', 'atmos', 'flac24bit', 'hires', 'flac', '320k', '128k'],
  qs: ['flac24bit', 'hires', 'flac', '320k', '128k'],
}

// 请求档位 → 内部降档链（flac24bit 从平台最高档开始探；低档从本档开始）
const planQualities = function (platform, requested) {
  const order = PLATFORM_ORDER[platform] || ['flac', '320k', '128k']
  let chain
  if (requested === 'flac24bit') {
    chain = order.slice() // 全链，自动-best
  } else {
    const ix = order.indexOf(requested)
    chain = ix >= 0 ? order.slice(ix) : [requested].concat(order.slice(order.indexOf('flac') >= 0 ? order.indexOf('flac') : order.length - 1))
  }
  return chain
}

// 后端能力 + Cookie 门控过滤（无谓请求为零）
const backendSupports = function (entry, q) {
  if (entry.qualities && entry.qualities.indexOf(q) < 0) return false
  if (entry.cookieGate && entry.cookieGate.indexOf(q) >= 0) {
    const has = entry.cookieFor === 'wy' ? HAS_WY_COOKIE : HAS_TX_COOKIE
    if (!has) return false
  }
  return true
}

// ==================== 8. L0 注册表（唯一配置真相源，设计稿 §3.1） ====================
// tier: 0=立即竞速 1=2.5s 放行 2=5s 放行；budgetMs=实测P95×1.5~2；ttlClass=产出链接缓存级别
const REGISTRY = [
  // ---- tx（QQ音乐）----
  { id: 'vkeys-tx', name: 'vkeys', platform: 'tx', tier: 0, budgetMs: 2000, ttlClass: 'short', adapter: 'vkeys' },
  { id: 'qq-official', name: 'QQ官方', platform: 'tx', tier: 0, budgetMs: 2500, ttlClass: 'medium', adapter: 'qqOfficial', authoritative: true, cookieFor: 'tx', cookieGate: ['flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'] },
  { id: 'baimusic-tx', name: 'baimusic', platform: 'tx', tier: 1, budgetMs: 3000, ttlClass: 'short', adapter: 'baimusic' },
  { id: 'haitang-tx', name: '云记QQ主线', platform: 'tx', tier: 1, budgetMs: 5500, ttlClass: 'short', adapter: 'haitang', haitangSource: 'tx', host: HTS_MAIN },
  { id: 'haitang-tx-bak', name: '云记QQ备用', platform: 'tx', tier: 2, budgetMs: 4000, ttlClass: 'short', adapter: 'haitang', haitangSource: 'tx', host: HTS_BAK },
  { id: 'xinghai-tx', name: '星海QQ', platform: 'tx', tier: 2, budgetMs: 4000, ttlClass: 'short', adapter: 'xinghai' },
  // ---- wy（网易云）池薄，重点保护 ----
  { id: 'wy-official', name: '网易云官方', platform: 'wy', tier: 0, budgetMs: 2500, ttlClass: 'medium', adapter: 'wyOfficial', authoritative: true, cookieFor: 'wy', cookieGate: ['master', 'atmos', 'flac24bit', 'hires'] },
  { id: 'xinghai-wy', name: '星海网易云', platform: 'wy', tier: 1, budgetMs: 6000, ttlClass: 'short', adapter: 'xinghai' },
  // ---- kw（酷我）----
  { id: 'kuwo-mobile', name: '酷我手机版', platform: 'kw', tier: 0, budgetMs: 3000, ttlClass: 'short', adapter: 'kuwoMobile', authoritative: true },
  { id: 'kuwo-official', name: '酷我官方', platform: 'kw', tier: 0, budgetMs: 3000, ttlClass: 'short', adapter: 'kuwoOfficial', authoritative: true },
  { id: 'kuwo-stream', name: '酷我流媒体直链', platform: 'kw', tier: 0, budgetMs: 2500, ttlClass: 'long', adapter: 'kuwoStream', qualities: ['hires', 'atmos', 'atmos_plus', 'master'] }, // 实测服务端硬限：仅收这4档
  { id: 'haitang-kw', name: '云记酷我', platform: 'kw', tier: 1, budgetMs: 5500, ttlClass: 'short', adapter: 'haitang', haitangSource: 'kw', host: HTS_MAIN, qualities: ['master', 'atmos_plus', 'atmos'] }, // 实测海堂KW仅此3档
  { id: 'xinghai-kw', name: '星海酷我', platform: 'kw', tier: 1, budgetMs: 4000, ttlClass: 'short', adapter: 'xinghai' },
  // ---- kg（酷狗）----
  { id: 'kugou-official', name: '酷狗官方', platform: 'kg', tier: 0, budgetMs: 2000, ttlClass: 'short', adapter: 'kugouOfficial', authoritative: true },
  { id: 'haitang-kg', name: '云记酷狗', platform: 'kg', tier: 1, budgetMs: 5500, ttlClass: 'short', adapter: 'haitang', haitangSource: 'kg', host: HTS_MAIN },
  { id: 'xinghai-kg', name: '星海酷狗', platform: 'kg', tier: 2, budgetMs: 4000, ttlClass: 'short', adapter: 'xinghai' },
  // ---- mg（咪咕）----
  { id: 'migu-api', name: '咪咕API', platform: 'mg', tier: 0, budgetMs: 4000, ttlClass: 'short', adapter: 'miguApi', authoritative: true },
  { id: 'haitang-mg', name: '云记咪咕', platform: 'mg', tier: 0, budgetMs: 5500, ttlClass: 'short', adapter: 'haitangMg', host: HTS_MAIN },
  { id: 'xinghai-mg', name: '星海咪咕', platform: 'mg', tier: 1, budgetMs: 4000, ttlClass: 'short', adapter: 'xinghai' },
  // ---- qs（汽水）：洛雪官方 key 白名单不含 qs，声明后以实测为准（设计稿 §5.3）----
  { id: 'xinghai-qs', name: '星海汽水', platform: 'qs', tier: 0, budgetMs: 4000, ttlClass: 'short', adapter: 'xinghai' },
]

const REGISTRY_BY_PLATFORM = {}
for (const entry of REGISTRY) {
  if (!REGISTRY_BY_PLATFORM[entry.platform]) REGISTRY_BY_PLATFORM[entry.platform] = []
  REGISTRY_BY_PLATFORM[entry.platform].push(entry)
}
// ==================== 9. L1 适配器（每后端一个纯函数：入参 ctx → 出参 URL 或抛 QLError） ====================
// ctx = { id, platform, quality(协商后档位), musicInfo, budgetMs, bag, entry }

const adapters = {}

// ---- 音质映射表（移植自已审计的 v4.0.1，键位与实测行为一致）----
const VKEYS_Q = { '128k': '8', '320k': '9', flac: '10', flac24bit: '16', hires: '14', atmos: '13', atmos_plus: '12', master: '11' }
const TX_FILE_CONFIG = {
  '128k': { s: 'M500', e: '.mp3' }, '320k': { s: 'M800', e: '.mp3' },
  flac: { s: 'F000', e: '.flac' }, flac24bit: { s: 'Q000', e: '.flac' },
  hires: { s: 'Q000', e: '.flac' }, atmos: { s: 'Q001', e: '.flac' },
  atmos_plus: { s: 'Q003', e: '.flac' }, master: { s: 'AI00', e: '.flac' },
}
const HTS_TX_LEVEL = { '128k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'hires', atmos_plus: 'sur', master: 'jymaster' }
const HTS_KG_LEVEL = { '128k': 'standard', '192k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'atmos', atmos_plus: 'atmos', master: 'clear' }
const HTS_KW_LEVEL = { atmos: 'atmos', atmos_plus: 'atmos_plus', master: 'master' } // 实测海堂KW仅此3档
const WY_LEVEL_MAP = { '128k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'sky', master: 'jymaster' }
const KW_BR_MAP = { '128k': '128kmp3', '192k': '128kmp3', '320k': '320kmp3', flac: '2000kflac', flac24bit: '4000kflac' }
const KW_STREAM_LEVEL = { hires: 'hires', atmos: 'atmos', atmos_plus: 'atmos_plus', master: 'master' }
const MIGU_LEVEL = { '128k': 'PQ', '320k': 'HQ', flac: 'SQ', flac24bit: 'ZQ', hires: 'ZQ' }
const XINGHAI_SOURCE = { tx: 'qq', wy: 'netease', kw: 'kw', kg: 'kg', mg: 'migu', qs: 'qs' }

// ---- vkeys (tx) ----
adapters.vkeys = async function (ctx) {
  const q = VKEYS_Q[ctx.quality]
  if (!q) throw makeError('QUALITY', 'vkeys 不支持音质 ' + ctx.quality)
  const res = await httpFetch('https://api.vkeys.cn/v2/music/tencent/geturl?mid=' + encodeURIComponent(ctx.id) + '&quality=' + q,
    { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_PC, Accept: 'application/json' } }, ctx.bag)
  const url = extractUrl(res.body, [['data', 'url'], ['url']])
  if (url) return url
  throw classifyHttp(res.statusCode, res.body, 'vkeys')
}

// ---- QQ官方 vkey (tx) ----
adapters.qqOfficial = async function (ctx) {
  const fi = TX_FILE_CONFIG[ctx.quality]
  if (!fi) throw makeError('QUALITY', 'QQ官方 不支持音质 ' + ctx.quality)
  const file = fi.s + ctx.id + fi.e
  const body = {
    req_0: {
      module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
      param: { filename: [file], guid: randomGuid(), songmid: [String(ctx.id)], songtype: [0], uin: '0', loginflag: HAS_TX_COOKIE ? 1 : 0, platform: '20' },
    },
    loginUin: '0', comm: { uin: '0', format: 'json', ct: 24, cv: 0 },
  }
  const headers = { 'Content-Type': 'application/json', 'User-Agent': UA_PC, Referer: 'https://y.qq.com/' }
  if (HAS_TX_COOKIE) headers.Cookie = TX_COOKIE
  const res = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', { method: 'POST', timeout: ctx.budgetMs, headers: headers, body: JSON.stringify(body) }, ctx.bag)
  const d = res.body
  const info = d && d.req_0 && d.req_0.data && d.req_0.data.midurlinfo && d.req_0.data.midurlinfo[0]
  if (info && info.purl) {
    const sip = (d.req_0.data.sip && d.req_0.data.sip.length) ? d.req_0.data.sip : ['https://isure.stream.qqmusic.qq.com/']
    return sip[Math.floor(Math.random() * sip.length)] + info.purl
  }
  throw classifyHttp(res.statusCode, d, 'QQ官方')
}

// ---- baimusic (tx)：魔改AES + HMAC-SHA256 签名 + RC4 响应解密 ----
adapters.baimusic = async function (ctx) {
  const q = ctx.quality === 'hires' ? 'flac24bit' : ctx.quality
  const plain = JSON.stringify({ mid: String(ctx.id), quality: q })
  const enc = magicAesEncrypt(plain)
  const sig = hmacSha256Hex(BAIMUSIC_HMAC_KEY, utf8Encode(enc))
  const res = await httpFetch('http://106.55.0.102/baimusic/qqhoturl.php', {
    method: 'POST', timeout: ctx.budgetMs,
    headers: { 'User-Agent': UA_AND, Accept: '*/*', 'Content-Type': 'application/octet-stream', 'X-Sig': sig },
    body: enc,
  }, ctx.bag)
  const d = res.body
  if (!d || typeof d !== 'object' || !d.d) throw classifyHttp(res.statusCode, d, 'baimusic')
  let dec
  try { dec = JSON.parse(rc4Decrypt(d.d)) } catch (e) { throw makeError('PROTOCOL', 'baimusic: 响应解密失败') }
  if (dec && dec.url) return dec.url
  throw classifyHttp(200, dec, 'baimusic')
}

// ---- 云记（海堂）通用：tx / kw / kg ----
adapters.haitang = async function (ctx) {
  const entry = ctx.entry
  const levelMap = entry.haitangSource === 'tx' ? HTS_TX_LEVEL : entry.haitangSource === 'kg' ? HTS_KG_LEVEL : HTS_KW_LEVEL
  const level = levelMap[ctx.quality]
  if (!level) throw makeError('QUALITY', entry.name + ' 不支持音质 ' + ctx.quality)
  const res = await httpFetch(entry.host + 'music/resolve-url', {
    method: 'POST', timeout: ctx.budgetMs,
    headers: { 'Content-Type': 'application/json', 'User-Agent': HTS_UA, 'x-request-id': genRequestId() },
    body: { source: entry.haitangSource, rid: String(ctx.id), level: level },
  }, ctx.bag)
  const d = res.body
  if (d && d.data && d.data.url) return d.data.url
  throw classifyHttp(res.statusCode, d, entry.name)
}

// ---- 云记咪咕：standard 解析 + CDN 路径改写 + 逐档 HEAD 探测降级 ----
const MG_PATH_DEFAULT = '标清高清/MP3_128_16_Stero'
const MG_QUALITY_PATH = {
  '128k': { dir: MG_PATH_DEFAULT, ext: '.mp3' },
  '320k': { dir: '标清高清/MP3_320_16_Stero', ext: '.mp3' },
  flac: { dir: '歌曲下载/flac', ext: '.flac' },
  flac24bit: { dir: '歌曲下载/flac_24bit', ext: '.flac' },
  hires: { dir: '歌曲下载/flac_24bit', ext: '.flac' },
  atmos: { dir: '歌曲下载/wav_3d', ext: '.wav' },
  master: { dir: '歌曲下载/wav_32bit', ext: '.wav' },
}
const MG_QUALITY_CHAIN = {
  master: ['master', 'flac', '320k', '128k'],
  atmos: ['atmos', 'flac', '320k', '128k'],
  hires: ['hires', 'flac', '320k', '128k'],
  flac24bit: ['flac24bit', 'flac', '320k', '128k'],
  flac: ['flac', '320k', '128k'],
  '320k': ['320k', '128k'],
  '128k': ['128k'],
}
const rewriteMiguUrl = function (rawUrl, quality) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl
  const target = MG_QUALITY_PATH[quality]
  if (!target) return rawUrl
  try {
    let u = decodeURIComponent(rawUrl).split('?')[0] // 带签名 query 改路径会 404，实测必须去掉
    const before = u
    u = u.replace(MG_PATH_DEFAULT, target.dir)
    u = u.replace(/\.mp3$/, target.ext)
    if (u === before && quality !== '128k') DEBUGLog('[mg] 链接未命中音质路径，可能仍为 128k')
    return encodeURI(u)
  } catch (e) { return rawUrl }
}
const probePlayable = async function (url, bag) {
  try {
    const res = await httpFetch(url, { method: 'HEAD', timeout: 5000, headers: { 'User-Agent': UA_AND } }, bag)
    return res.statusCode >= 200 && res.statusCode < 400
  } catch (e) { return true } // 探测失败时放行，宁可交回请求档位
}
const resolveMiguUrl = async function (rawUrl, quality, bag) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl
  const chain = MG_QUALITY_CHAIN[quality] || [quality]
  let lastUrl = rawUrl
  for (let i = 0; i < chain.length; i++) {
    const url = rewriteMiguUrl(rawUrl, chain[i])
    if (!url) continue
    if (url === lastUrl && i > 0) continue
    lastUrl = url
    if (url === rawUrl) return url // 非咪咕 CDN，无法改写
    if (i === chain.length - 1) return url // 兜底档不再探测
    if (await probePlayable(url, bag)) return url
    DEBUGLog('[mg] 档位不可用，降级:', chain[i], '->', chain[i + 1])
  }
  return lastUrl
}
adapters.haitangMg = async function (ctx) {
  const res = await httpFetch(HTS_MAIN + 'music/resolve-url', {
    method: 'POST', timeout: ctx.budgetMs,
    headers: { 'Content-Type': 'application/json', 'User-Agent': HTS_UA, 'x-request-id': genRequestId() },
    body: { source: 'mg', rid: String(ctx.id), level: 'standard' },
  }, ctx.bag)
  const d = res.body
  if (!d || !d.data || !d.data.url) throw classifyHttp(res.statusCode, d, '云记咪咕')
  return resolveMiguUrl(d.data.url, ctx.quality, ctx.bag)
}

// ---- 星海（yy.zddyr.top，全平台；参数形态按平台区分，移植自 v4.0.1 各池实现）----
adapters.xinghai = async function (ctx) {
  const mi = ctx.musicInfo || {}
  const params = { source: XINGHAI_SOURCE[ctx.platform] || String(ctx.platform) }
  if (ctx.platform === 'tx' || ctx.platform === 'wy' || ctx.platform === 'mg') {
    params.songmid = String(ctx.id)
    params.quality = ctx.quality
  } else if (ctx.platform === 'kw') {
    params.name = mi.name || ''
    params.singer = mi.singer || ''
    params.songmid = String(ctx.id)
    params.interval = mi.interval || ''
    params.albumName = mi.albumName || mi.album || ''
    params.quality = ctx.quality
  } else if (ctx.platform === 'kg') {
    const hash = String(mi.hash || ctx.id)
    params.quality = ctx.quality
    params.songmid = String(mi.songmid || ctx.id)
    params.albumId = mi.albumId || ''
    params.mainHash = hash
    params.hash = hash
  } else { // qs：汽水为抖音加密流，需把 key 拼到链接上
    params.name = mi.name || ''
    params.singer = mi.singer || ''
    params.songmid = String(ctx.id)
    params.interval = mi.interval || ''
    params.albumName = mi.albumName || mi.album || ''
    params.quality = ctx.quality || ''
  }
  const query = Object.keys(params).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]) }).join('&')
  const res = await httpFetch('https://yy.zddyr.top/lx/api/?' + query, { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_PC, 'X-Client': 'XingHaiMusicSource' } }, ctx.bag)
  const d = res.body
  if (!d || Number(d.code) !== 200) throw classifyHttp(res.statusCode, d, '星海')
  if (ctx.platform === 'qs') {
    const data = d.data || {}
    let su = data.url || data.source_url || d.url || ''
    if (su && data.key && !/[?&]key=/.test(su)) su += (su.indexOf('?') >= 0 ? '&' : '?') + 'key=' + encodeURIComponent(data.key)
    if (su) return su
    throw makeError('QUALITY', '星海汽水: 未返回流媒体链接')
  }
  const url = d.url || (d.data && d.data.url) || ''
  if (url) return url
  throw makeError('QUALITY', '星海: 无数据')
}

// ---- 网易云官方 eapi（v4.0.1 修复版协议：ids 为 "[id]" 字符串，immerseType 仅 sky 携带）----
adapters.wyOfficial = async function (ctx) {
  const level = WY_LEVEL_MAP[ctx.quality] || 'standard'
  const eapiUrl = '/api/song/enhance/player/url/v1'
  const payload = { ids: '[' + String(ctx.id) + ']', level: level, encodeType: 'flac' }
  if (level === 'sky') payload.immerseType = 'c51'
  const enc = wyEapi(eapiUrl, payload)
  let cookieValue = 'os=pc; appver=2.10.2.200154; osver=; deviceId=pyncm!'
  if (HAS_WY_COOKIE) cookieValue = WY_COOKIE + '; ' + cookieValue
  const res = await httpFetch('https://interface3.music.163.com/eapi/song/enhance/player/url/v1', {
    method: 'POST', timeout: ctx.budgetMs,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA_WY_DESKTOP, Referer: 'https://music.163.com/', Cookie: cookieValue },
    body: 'params=' + enc.params,
  }, ctx.bag)
  const d = res.body
  const item = d && d.data && d.data[0]
  if (item && item.url && !item.freeTrialInfo) return item.url
  if (item && item.freeTrialInfo) throw makeError('AUTH', '网易云官方: VIP歌曲仅试听（配置 @wy_cookie 解锁完整版）')
  if (d && d.code && d.code !== 200) {
    if (d.code === 404 || d.code === 403) throw classifyHttp(d.code, d, '网易云官方')
    throw makeError('QUALITY', '网易云官方: code ' + d.code + ' ' + (d.message || ''))
  }
  throw classifyHttp(res.statusCode, d, '网易云官方')
}

// ---- 酷我官方 / 手机版 (kw) ----
adapters.kuwoOfficial = async function (ctx) {
  const br = KW_BR_MAP[ctx.quality]
  if (!br) throw makeError('QUALITY', '酷我官方 不支持音质 ' + ctx.quality)
  const mi = ctx.musicInfo || {}
  let rid = mi.rid || ''
  if (!rid && mi.musicrid) rid = String(mi.musicrid).replace(/^MUSIC_/, '')
  if (!rid) rid = String(ctx.id)
  const res = await httpFetch('https://mobi.kuwo.cn/mobi.s?f=web&rid=' + encodeURIComponent(rid) + '&br=' + br + '&source=jiakong&type=convert_url_with_sign&surl=1',
    { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_AND } }, ctx.bag)
  const d = res.body
  const url = d && d.code === 200 && d.data && (d.data.surl || d.data.url)
  if (url) return url
  throw classifyHttp(res.statusCode, d, '酷我官方')
}
adapters.kuwoMobile = async function (ctx) {
  const br = KW_BR_MAP[ctx.quality]
  if (!br) throw makeError('QUALITY', '酷我手机版 不支持音质 ' + ctx.quality)
  const res = await httpFetch('https://nmobi.kuwo.cn/mobi.s?f=web&user=0&source=kwplayerhd_ar_4.3.0.8_tianbao_T1A_qirui.apk&type=convert_url_with_sign&rid=' + encodeURIComponent(ctx.id) + '&br=' + br,
    { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_AND } }, ctx.bag)
  const d = res.body
  const url = d && d.code === 200 && d.data && (d.data.surl || d.data.url)
  if (url) return url
  throw classifyHttp(res.statusCode, d, '酷我手机版')
}
// ---- 酷我流媒体直链 (kw，仅高音质)：不发请求，直接拼链接交播放器 ----
adapters.kuwoStream = async function (ctx) {
  const level = KW_STREAM_LEVEL[ctx.quality]
  if (!level) throw makeError('QUALITY', '酷我流媒体 不支持音质 ' + ctx.quality)
  return 'http://175.27.166.236:8928/kwstream?id=' + encodeURIComponent(ctx.id) + '&level=' + level + '&stream=1'
}

// ---- 酷狗官方 (kg) ----
adapters.kugouOfficial = async function (ctx) {
  const mi = ctx.musicInfo || {}
  const res = await httpFetch('https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=' + encodeURIComponent(String(ctx.id)) + '&platid=4&album_id=' + encodeURIComponent(mi.albumId || '') + '&mid=00000000000000000000000000000000',
    { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_PC, Referer: 'https://www.kugou.com/' } }, ctx.bag)
  const d = res.body
  if (d && d.status === 1 && d.data && (d.data.play_backup_url || d.data.play_url)) return d.data.play_backup_url || d.data.play_url
  throw classifyHttp(res.statusCode, d, '酷狗官方')
}

// ---- 咪咕API (mg) ----
adapters.miguApi = async function (ctx) {
  const level = MIGU_LEVEL[ctx.quality]
  if (!level) throw makeError('QUALITY', '咪咕API 不支持音质 ' + ctx.quality)
  const res = await httpFetch('https://app.c.nf.migu.cn/MIGUM2.0/strategy/listen-url/v2.2?copyrightId=' + encodeURIComponent(String(ctx.id)) + '&quality=' + level,
    { method: 'GET', timeout: ctx.budgetMs, headers: { 'User-Agent': UA_AND, Referer: 'https://app.c.nf.migu.cn/' } }, ctx.bag)
  const url = extractUrl(res.body, [['data', 'url'], ['url'], ['data', 'playUrl'], ['playUrl']])
  if (url) return url
  throw classifyHttp(res.statusCode, res.body, '咪咕API')
}

// ==================== 10. L3 调度器：分层竞速 + 预算制 + 取消（设计稿 §3.2 / §4） ====================
const SCHED = { firstBudget: 2500, wave2At: 5000, totalBudget: 8000 }

const settleOk = function (state, url) {
  if (state.settled) return
  state.settled = true
  for (const t of state.timers) clearTimeout(t)
  for (const fn of state.bag.cancels.splice(0)) { try { fn() } catch (e) {} }
  if (state.resolve) state.resolve(url)
}
const settleFail = function (state, err) {
  if (state.settled) return
  state.settled = true
  for (const t of state.timers) clearTimeout(t)
  for (const fn of state.bag.cancels.splice(0)) { try { fn() } catch (e) {} }
  if (state.reject) state.reject(err)
}

const withBudget = function (p, ms) {
  return new Promise(function (resolve, reject) {
    const t = setTimeout(function () { reject(makeError('NETWORK', '后端预算超时 ' + ms + 'ms')) }, ms)
    p.then(function (v) { clearTimeout(t); resolve(v) }, function (e) { clearTimeout(t); reject(e) })
  })
}

const extractSongId = function (platform, musicInfo) {
  const mi = musicInfo || {}
  if (platform === 'tx') return String(mi.songmid || mi.id || mi.hash || '')
  if (platform === 'kw') {
    let rid = mi.rid || ''
    if (!rid && mi.musicrid) rid = String(mi.musicrid).replace(/^MUSIC_/, '')
    return String(rid || mi.songmid || mi.id || mi.hash || '')
  }
  return String(mi.hash || mi.songmid || mi.id || '')
}

// 单后端尝试：能力过滤 → 限流 → 音质链逐级（QUALITY 降档重试一次链路）→ 熔断记录
const tryBackend = async function (ctxBase, entry, chain, state) {
  if (state.settled) return
  if (!Health.available(entry.id)) { DEBUGLog('[熔断] 跳过冷却中后端 ' + entry.id); return }
  await acquireRateSlot(entry.id)
  if (state.settled) return
  const myChain = chain.filter(function (q) { return backendSupports(entry, q) })
  if (!myChain.length) return
  state.ranAny = true
  let lastErr = null
  for (let i = 0; i < myChain.length; i++) {
    if (state.settled) return
    const q = myChain[i]
    const t0 = Date.now()
    try {
      const ctx = Object.assign({}, ctxBase, { quality: q, entry: entry })
      const url = await withBudget(adapters[entry.adapter](ctx), entry.budgetMs + 800)
      const ms = Date.now() - t0
      Health.record(entry.id, true, ms, null)
      if (state.settled) return
      if (isHttpUrl(url)) {
        state.winner = entry
        state.winnerQuality = q
        settleOk(state, url)
        return
      }
      lastErr = makeError('PROTOCOL', entry.name + ': 返回无效链接')
    } catch (e) {
      if (state.settled) return // 已被取消的落败请求，不计入健康
      const le = asQLError(e)
      Health.record(entry.id, false, Date.now() - t0, le.qinglanType)
      if (le.qinglanType === 'NOTFOUND' && entry.authoritative) { settleFail(state, le); return } // 权威源确认不存在 → 短路
      if (le.qinglanType === 'QUALITY') { lastErr = le; continue } // 降档重试下一档
      lastErr = le
      break // NETWORK/PROTOCOL/QUOTA/AUTH：本后端本轮结束
    }
  }
  if (lastErr) {
    if (state.attempts.length < 12) state.attempts.push(entry.name + '[' + lastErr.qinglanType + ']: ' + String(lastErr.message).slice(0, 90))
    DEBUGLog('[尝试] ' + entry.id + ' 失败: ' + lastErr.qinglanType + ' ' + lastErr.message)
  }
}

// 分层竞速：T0 立即 → T1 @2.5s → T2 @5s → 8s 硬截止；先到先得以取消句柄中止落败方
const raceWaves = async function (platform, id, chain, musicInfo, meta) {
  const state = { settled: false, resolve: null, reject: null, bag: { cancels: [] }, timers: [], attempts: [], winner: null, winnerQuality: null, ranAny: false }
  const promise = new Promise(function (res, rej) { state.resolve = res; state.reject = rej })
  const ctxBase = { id: id, platform: platform, musicInfo: musicInfo || {}, bag: state.bag }
  const entries = (REGISTRY_BY_PLATFORM[platform] || []).slice().sort(function (a, b) { return Health.score(b.id) - Health.score(a.id) })
  const waves = [[], [], []]
  for (const e of entries) waves[Math.min(e.tier || 0, 2)].push(e)
  // 实现细化 R1：某波次全部结束且无结果时立即放行下一波（预算是上限而非必须等待，死池场景零浪费）
  const waveFired = [false, false, false]
  const wavePending = [0, 0, 0]
  const launchWave = function (ti) {
    if (waveFired[ti] || state.settled) return
    waveFired[ti] = true
    const onWaveItemDone = function () {
      wavePending[ti]--
      if (state.settled || wavePending[ti] > 0) return
      if (ti < 2) launchWave(ti + 1)
      else if (!state.ranAny) settleFail(state, makeError('NOTFOUND', '所有后端均在熔断冷却中，请稍后再试'))
    }
    for (const e of waves[ti]) {
      wavePending[ti]++
      tryBackend(ctxBase, e, chain, state).then(onWaveItemDone, onWaveItemDone)
    }
    // 空波次/全部被熔断跳过：立即贯通
    if (!state.settled && wavePending[ti] <= 0) {
      if (ti < 2) launchWave(ti + 1)
      else if (!state.ranAny) settleFail(state, makeError('NOTFOUND', '所有后端均在熔断冷却中，请稍后再试'))
    }
  }
  state.timers.push(setTimeout(function () {
    if (state.settled) return
    const detail = state.attempts.length ? '\n' + state.attempts.map(function (a) { return '· ' + a }).join('\n') : ''
    settleFail(state, makeError('NOTFOUND', '所有后端均失败（' + state.attempts.length + ' 次尝试）' + detail))
  }, SCHED.totalBudget))
  launchWave(0)
  state.timers.push(setTimeout(function () { launchWave(1) }, SCHED.firstBudget))
  state.timers.push(setTimeout(function () { launchWave(2) }, SCHED.wave2At))
  const url = await promise
  if (meta && meta.cacheKey && state.winner) {
    cacheSet(meta.cacheKey, url, state.winner.id, state.winnerQuality, state.winner.ttlClass)
    DEBUGLog('[出链] ' + platform + ' ' + id + ' ← ' + state.winner.name + ' (' + state.winnerQuality + ')')
  }
  return url
}

// ==================== 11. L4 决策：缓存 → singleflight → 竞速（含后台续期） ====================
const scheduleRefresh = function (cacheKey, platform, id, chain, musicInfo) {
  if (REFRESHING.has(cacheKey) || INFLIGHT.has(cacheKey)) return
  REFRESHING.add(cacheKey)
  raceWaves(platform, id, chain, musicInfo, { cacheKey: cacheKey }).then(
    function () { REFRESHING.delete(cacheKey) },
    function () { REFRESHING.delete(cacheKey) }
  )
}

const notifiedDowngrade = {}
const resolveMusicUrl = async function (source, musicInfo, requestedQuality) {
  const platform = String(source || '')
  if (!REGISTRY_BY_PLATFORM[platform]) throw makeError('NOTFOUND', '未知音源: ' + platform)
  const id = extractSongId(platform, musicInfo)
  if (!id) throw makeError('NOTFOUND', '无法从 musicInfo 提取歌曲ID')
  const chain = planQualities(platform, requestedQuality)
  const anon = (platform === 'tx' && !HAS_TX_COOKIE) || (platform === 'wy' && !HAS_WY_COOKIE)
  // 无 Cookie 时的高音质提示（设计稿 §3.4：一次性控制台说明，避免用户困惑）
  if (anon && (requestedQuality === 'flac24bit' || requestedQuality === 'hires')) {
    const noteKey = platform + '|' + requestedQuality
    if (!notifiedDowngrade[noteKey]) {
      notifiedDowngrade[noteKey] = true
      try { console.log('[轻澜] 未配置 ' + (platform === 'tx' ? '@tx_cookie' : '@wy_cookie') + '，官方接口高音质档将自动跳过（第三方线路仍可能出高音质）') } catch (e) {}
    }
  }
  const cacheKey = platform + '|' + id + '|' + String(requestedQuality || '') + '|' + (anon ? 'anon' : 'auth')
  const hit = cacheGet(cacheKey)
  if (hit) {
    DEBUGLog('[缓存命中] ' + cacheKey + ' ← ' + hit.backend)
    if (hit.expire - Date.now() < 120000) scheduleRefresh(cacheKey, platform, id, chain, musicInfo) // 临期后台续期
    return hit.url
  }
  const flight = INFLIGHT.get(cacheKey)
  if (flight) { DEBUGLog('[合流] ' + cacheKey); return flight }
  const p = raceWaves(platform, id, chain, musicInfo, { cacheKey: cacheKey }).then(
    function (url) { INFLIGHT.delete(cacheKey); return url },
    function (e) { INFLIGHT.delete(cacheKey); throw e }
  )
  INFLIGHT.set(cacheKey, p)
  return p
}

// ==================== 12. L5 入口与初始化（inited 前任何异常都不允许中断 → 全程防御） ====================
try {
  if (typeof lxOn === 'function' && EVENT_NAMES.request) {
    lxOn(EVENT_NAMES.request, function (arg) {
      const source = arg && arg.source
      const action = arg && arg.action
      const info = (arg && arg.info) || {}
      if (action === 'musicUrl') {
        return resolveMusicUrl(source, info.musicInfo, info.type).then(
          function (url) { return url },
          function (err) {
            try { console.log('[轻澜][失败] ' + source + ': ' + ((err && err.message) || err)) } catch (e) {}
            return Promise.reject(err)
          }
        )
      }
      return Promise.reject(new Error('action not support: ' + action))
    })
  }
  const NAME_MAP = { tx: 'QQ音乐', wy: '网易云音乐', kw: '酷我音乐', kg: '酷狗音乐', mg: '咪咕音乐', qs: '汽水音乐' }
  const sources = {}
  for (const key of Object.keys(NAME_MAP)) {
    sources[key] = { name: NAME_MAP[key], type: 'music', actions: ['musicUrl'], qualitys: DECLARED_QUALITIES.slice() }
  }
  if (typeof lxSend === 'function') {
    lxSend(EVENT_NAMES.inited, { openDevTools: false, sources: sources })
  }
  // 更新通道（设计稿 §3.6）：仅当用户自配 @update_url 时启用，指向用户可控地址
  if (UPDATE_URL && typeof lxSend === 'function' && EVENT_NAMES.updateAlert) {
    try {
      lxSend(EVENT_NAMES.updateAlert, {
        log: '轻澜聚合音源 v1.0.0\n· 熔断调度 + 分层竞速，死池零浪费\n· 12 个健康池 / 6 平台\n· 高音质可在脚本头部配置 @tx_cookie / @wy_cookie',
        updateUrl: UPDATE_URL,
      })
    } catch (e) {}
  }
  try {
    console.log('[轻澜] v1.0.0 加载完成 | 注册表 ' + REGISTRY.length + ' 条目 / 6 平台 | Cookie: tx=' + (HAS_TX_COOKIE ? '已配' : '未配') + ' wy=' + (HAS_WY_COOKIE ? '已配' : '未配'))
  } catch (e) {}
} catch (e) {
  try { console.log('[轻澜] 初始化异常: ' + (e && e.message)) } catch (e2) {}
}
