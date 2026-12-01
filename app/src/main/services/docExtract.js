// 多格式笔记：扩展名 → 类型登记 + 正文抽取。
// - 文本类（md/txt/csv/json/yaml/代码/html）直接读原文，html 去标签；
// - 图片与老式二进制 Office（doc/xls/ppt）不抽正文，仅按文件名参与检索；
// - PDF 用 unpdf 抽字，OOXML/ODF 用 fflate 解压后抽 XML 文本。
const fs = require('fs')
const path = require('path')

const TEXT_READ_LIMIT = 400 * 1024       // 单条笔记参与索引的最大字符数
const EXTRACT_MAX_SIZE = 20 * 1024 * 1024

const KIND_BY_EXT = {
  '.md': 'markdown', '.markdown': 'markdown',
  '.txt': 'text', '.log': 'text', '.csv': 'text', '.tsv': 'text',
  '.json': 'text', '.yaml': 'text', '.yml': 'text', '.xml': 'text', '.ini': 'text', '.toml': 'text',
  '.js': 'text', '.mjs': 'text', '.cjs': 'text', '.ts': 'text', '.jsx': 'text', '.tsx': 'text',
  '.py': 'text', '.go': 'text', '.rs': 'text', '.java': 'text', '.c': 'text', '.h': 'text',
  '.cpp': 'text', '.hpp': 'text', '.cs': 'text', '.sh': 'text', '.ps1': 'text', '.sql': 'text', '.css': 'text',
  '.html': 'text', '.htm': 'text',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image',
  '.bmp': 'image', '.svg': 'image', '.ico': 'image',
  '.pdf': 'pdf',
  '.docx': 'office', '.xlsx': 'office', '.pptx': 'office',
  '.odt': 'office', '.ods': 'office', '.odp': 'office',
  '.doc': 'legacy', '.xls': 'legacy', '.ppt': 'legacy'
}

const HTML_EXT = new Set(['.html', '.htm'])

function extOf(name) {
  const b = path.basename(String(name || '')).toLowerCase()
  const i = b.lastIndexOf('.')
  return i > 0 ? b.slice(i) : ''
}

function kindOf(name) { return KIND_BY_EXT[extOf(name)] || '' }
function isSupportedName(name) { return kindOf(name) !== '' }
function isTextKind(kind) { return kind === 'markdown' || kind === 'text' }
function isEditableKind(kind) { return isTextKind(kind) }

function safeChar(code) {
  try { return String.fromCodePoint(code) } catch { return '' }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&apos;/gi, "'").replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => safeChar(parseInt(d, 10)))
    .replace(/&amp;/gi, '&')
}

function normalizeText(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

function stripHtml(html) {
  let s = String(html || '')
  s = s.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  s = s.replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|td)>/gi, '\n')
  s = s.replace(/<[^>]+>/g, ' ')
  return normalizeText(decodeEntities(s))
}

// OOXML / ODF 文本：段落边界换行后去标签
function textFromXml(xml) {
  let s = String(xml || '')
  s = s.replace(/<\/(w:p|a:p|text:p|text:h|text:list-item|table:table-row)>/gi, '\n')
  s = s.replace(/<w:tab\b[^>]*\/?>/gi, ' ')
  s = s.replace(/<[^>]+>/g, '')
  return normalizeText(decodeEntities(s))
}

async function extractPdf(absPath) {
  const buf = fs.readFileSync(absPath)
  const mod = await import('unpdf')
  const res = await mod.extractText(new Uint8Array(buf), { mergePages: true })
  const t = Array.isArray(res && res.text) ? res.text.join('\n') : String((res && res.text) || '')
  return t.slice(0, TEXT_READ_LIMIT)
}

function extractOffice(absPath, ext) {
  const { unzipSync, strFromU8 } = require('fflate')
  const files = unzipSync(new Uint8Array(fs.readFileSync(absPath)))
  const names = Object.keys(files)
  const pick = (n) => (files[n] ? strFromU8(files[n]) : '')
  const num = (n) => Number((/(\d+)\.xml$/.exec(n) || [])[1]) || 0
  const parts = []
  if (ext === '.docx') {
    parts.push(textFromXml(pick('word/document.xml')))
  } else if (ext === '.odt' || ext === '.ods' || ext === '.odp') {
    parts.push(textFromXml(pick('content.xml')))
  } else if (ext === '.pptx') {
    for (const n of names.filter((x) => /^ppt\/slides\/slide\d+\.xml$/.test(x)).sort((a, b) => num(a) - num(b))) {
      parts.push(textFromXml(strFromU8(files[n])))
    }
  } else if (ext === '.xlsx') {
    parts.push(textFromXml(pick('xl/sharedStrings.xml')))
    for (const n of names.filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/.test(x)).sort((a, b) => num(a) - num(b))) {
      parts.push(textFromXml(strFromU8(files[n])))
    }
  }
  return parts.join('\n').slice(0, TEXT_READ_LIMIT)
}

// 抽取正文（失败返回空串，仅按文件名参与检索）
async function extractText(absPath) {
  const ext = extOf(absPath)
  const name = path.basename(String(absPath || ''), ext)
  const kind = KIND_BY_EXT[ext] || ''
  if (!kind || kind === 'image' || kind === 'legacy') return { kind, name, text: '' }
  let st = null
  try { st = fs.statSync(absPath) } catch { return { kind, name, text: '' } }
  if (st.size > EXTRACT_MAX_SIZE) return { kind, name, text: '' }
  try {
    if (isTextKind(kind)) {
      const raw = fs.readFileSync(absPath, 'utf8').slice(0, TEXT_READ_LIMIT)
      return { kind, name, text: HTML_EXT.has(ext) ? stripHtml(raw) : raw }
    }
    if (kind === 'pdf') return { kind, name, text: await extractPdf(absPath) }
    if (kind === 'office') return { kind, name, text: extractOffice(absPath, ext) }
  } catch {}
  return { kind, name, text: '' }
}

module.exports = {
  KIND_BY_EXT, extOf, kindOf, isSupportedName, isTextKind, isEditableKind,
  stripHtml, textFromXml, extractText
}
