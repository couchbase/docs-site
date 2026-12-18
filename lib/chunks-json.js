'use strict'

/*
 * chunks-json: emit the site as structured chunks for the Docs Knowledge store.
 *
 * Every published page is split at its h2/h3 headings into chunks. Each chunk
 * is one JSON document carrying its text (as Markdown) plus everything Antora
 * knows about where it came from: product, version, latest or not, URL, owner,
 * review date and trust tier. That metadata is otherwise lost once the page
 * becomes HTML.
 *
 * Output is written beside the site, NOT into it, so adding this extension to
 * a playbook does not change a single published file:
 *
 *   <output_dir>/manifest.json
 *   <output_dir>/<component>/<version>.ndjson     (one chunk per line)
 *
 * Playbook usage:
 *
 *   antora:
 *     extensions:
 *     - require: ./lib/chunks-json.js
 *       output_dir: ./build/chunks      # default
 *       max_chars: 2000                 # default, soft limit per chunk
 *       trust_tier: official            # default
 *
 * Ordering: list this BEFORE ./lib/markdown-for-llm.js if both are used, as
 * that extension replaces the page HTML this one reads.
 *
 * Embargo: pages with :page-embargo: are skipped here, and any page another
 * extension removes from the catalog before publish (see ./lib/embargo.js) is
 * dropped as well, so embargoed content cannot reach the index.
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { parse } = require('node-html-parser')
const { NodeHtmlMarkdown } = require('node-html-markdown')

const nhm = new NodeHtmlMarkdown({
  textReplace: [
    [/[“”]/g, '"'],
    [/[‘’]/g, "'"],
  ],
})

const DEFAULTS = {
  outputDir: './build/chunks',
  maxChars: 2000,
  trustTier: 'official',
}

// headings that start a new chunk. h4 and below stay inside their parent chunk.
const SPLIT_ON = new Set(['H2', 'H3'])
// wrappers Asciidoctor puts around sections: look inside them, don't treat as a block
const isWrapper = (node) =>
  node.tagName === 'DIV' &&
  (node.id === 'preamble' ||
    node.classList.contains('sectionbody') ||
    node.classList.value.some((c) => /^sect\d$/.test(c)))

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex')
const squash = (s) => s.replace(/\s+/g, ' ').trim()

/**
 * Split one page's article HTML into sections at h2/h3.
 * Returns [{ anchor, headings: [h2, h3?], blocks: [html, ...] }]
 */
function sectionize (html) {
  const root = parse(html, { blockTextElements: { pre: true, script: false, style: false } })
  const sections = []
  let current = { anchor: '', headings: [], blocks: [] }
  let h2 = null

  const flush = () => {
    if (current.blocks.length) sections.push(current)
  }

  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType !== 1) {
        // loose text between blocks is rare, but keep it
        if (squash(child.rawText || '')) current.blocks.push(child.rawText)
        continue
      }
      if (SPLIT_ON.has(child.tagName)) {
        flush()
        const title = squash(child.text)
        if (child.tagName === 'H2') h2 = title
        current = {
          anchor: child.id || '',
          headings: child.tagName === 'H2' || !h2 ? [title] : [h2, title],
          blocks: [],
        }
      } else if (isWrapper(child)) {
        walk(child)
      } else {
        current.blocks.push(child.outerHTML)
      }
    }
  }

  walk(root)
  flush()
  return sections
}

// One block (a huge table or listing) can be many times the soft limit. Past
// the hard limit it is cut at line ends so it still fits an embedding request.
const HARD_LIMIT_FACTOR = 4
function splitOversized (md, hardMax) {
  if (md.length <= hardMax) return [md]
  const out = []
  let buf = ''
  for (const line of md.split('\n')) {
    if (buf && buf.length + line.length + 1 > hardMax) {
      out.push(buf)
      buf = ''
    }
    buf = buf ? `${buf}\n${line}` : line
  }
  if (buf) out.push(buf)
  return out
}

// a chunk that is only headings or punctuation has nothing to search or cite
const hasBody = (text) => /[\p{L}\p{N}]/u.test(text.replace(/^#+.*$/gm, ''))

/**
 * Pack a section's blocks into text parts of roughly maxChars each. A block is
 * never cut in half, so a single long code listing or table stays whole.
 */
function pack (blocks, maxChars) {
  const parts = []
  let buf = ''
  const pieces = blocks.flatMap((block) => splitOversized(nhm.translate(block).trim(), maxChars * HARD_LIMIT_FACTOR))
  for (const md of pieces) {
    if (!md) continue
    if (buf && buf.length + md.length + 2 > maxChars) {
      parts.push(buf)
      buf = ''
    }
    buf = buf ? `${buf}\n\n${md}` : md
  }
  if (buf) parts.push(buf)
  return parts
}

/**
 * Turn one page into chunk documents. `page` is plain data, so this can be
 * tested without running Antora.
 */
function chunkPage (page, { maxChars = DEFAULTS.maxChars } = {}) {
  const chunks = []
  const seen = new Map() // anchor -> times seen, for pages that repeat or omit heading ids
  for (const section of sectionize(page.html)) {
    const parts = pack(section.blocks, maxChars).filter(hasBody)
    if (!parts.length) continue
    const nth = seen.get(section.anchor) || 0
    seen.set(section.anchor, nth + 1)
    parts.forEach((text, part) => {
      const url = section.anchor ? `${page.url}#${section.anchor}` : page.url
      // the id is stable across builds for the same place in the same page, so
      // an unchanged chunk keeps its key and a changed one is updated in place
      const id = sha1([page.product, page.version, page.url, section.anchor, nth, part].join('|')).slice(0, 24)
      chunks.push({
        id: `chunk::${id}`,
        type: 'chunk',
        ...page.meta,
        url,
        page_url: page.url,
        page_title: page.title,
        headings: section.headings,
        anchor: section.anchor,
        part,
        text,
        content_hash: sha1(text),
      })
    })
  }
  return chunks
}

// empty attribute (e.g. `:page-status:`) counts as absent
const attr = (attributes, name) => attributes[name] || undefined

function pageMeta (page, contentCatalog, siteUrl, trustTier) {
  const { component, version, module: mod, relative, editUrl, origin } = page.src
  const attributes = page.asciidoc?.attributes || {}
  const comp = contentCatalog.getComponent(component)
  const versions = comp?.versions || []
  const rank = versions.findIndex((v) => v.version === version)
  const cv = versions[rank]

  return {
    product: component,
    product_title: comp?.title || component,
    version,
    version_display: cv?.displayVersion || version,
    is_latest: comp?.latest?.version === version,
    version_rank: rank + 1, // 1 = latest, same meaning as page-version-rank
    prerelease: Boolean(cv?.prerelease),
    module: mod,
    site_url: siteUrl,
    description: attr(attributes, 'description'),
    trust_tier: attr(attributes, 'page-trust-tier') || trustTier,
    owner: attr(attributes, 'page-owner'),
    audience: attr(attributes, 'page-audience'),
    reviewed: attr(attributes, 'page-reviewed'),
    topic_type: attr(attributes, 'page-topic-type'),
    status: attr(attributes, 'page-status'),
    edition: attr(attributes, 'page-edition'),
    source: {
      path: `${component}:${mod}:${relative}`,
      edit_url: editUrl,
      repo: origin?.url,
      ref: origin?.refname || origin?.branch || origin?.tag,
      commit: origin?.refhash,
    },
  }
}

module.exports.register = function ({ playbook, config = {} }) {
  const logger = this.getLogger('chunks-json')
  // Antora camelCases extension config keys; accept both spellings
  const opt = (camel, snake) => config[camel] ?? config[snake] ?? DEFAULTS[camel]
  const outputDir = path.resolve(playbook.dir || '.', opt('outputDir', 'output_dir'))
  const maxChars = Number(opt('maxChars', 'max_chars'))
  const trustTier = opt('trustTier', 'trust_tier')
  const siteUrl = (playbook.site.url || '').replace(/\/$/, '')

  // page -> chunks, built while the page body is still bare article HTML
  const built = new Map()

  this.once('documentsConverted', ({ contentCatalog }) => {
    const pages = contentCatalog.getPages(
      (page) => page.out && page.pub && page.mediaType === 'text/html' && page.asciidoc)

    for (const page of pages) {
      if (page.asciidoc.attributes['page-embargo'] != null) continue
      try {
        built.set(page, chunkPage({
          html: page.contents.toString(),
          url: page.pub.url,
          title: page.asciidoc.doctitle ? squash(parse(page.asciidoc.doctitle).text) : page.src.stem,
          product: page.src.component,
          version: page.src.version,
          meta: pageMeta(page, contentCatalog, siteUrl, trustTier),
        }, { maxChars }))
      } catch (err) {
        // one bad page must not fail the docs build
        logger.warn(`could not chunk ${page.pub.url}: ${err.message}`)
      }
    }
  })

  this.once('beforePublish', ({ contentCatalog }) => {
    // anything removed from the catalog since conversion (embargo, etc.) is dropped
    const published = new Set(contentCatalog.getPages((page) => page.out))
    const files = new Map()
    let pages = 0

    for (const [page, chunks] of built) {
      if (!published.has(page) || !chunks.length) continue
      pages++
      const file = path.join(page.src.component, `${page.src.version || '_'}.ndjson`)
      if (!files.has(file)) files.set(file, [])
      files.get(file).push(...chunks)
    }

    fs.rmSync(outputDir, { recursive: true, force: true })
    const manifest = {
      generated_at: new Date().toISOString(),
      site_url: siteUrl,
      schema_version: 1,
      pages,
      chunks: 0,
      files: [],
    }

    for (const [file, chunks] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      const body = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n'
      const target = path.join(outputDir, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, body)
      manifest.chunks += chunks.length
      manifest.files.push({
        path: file,
        product: chunks[0].product,
        version: chunks[0].version,
        chunks: chunks.length,
        sha1: sha1(body),
      })
    }

    fs.mkdirSync(outputDir, { recursive: true })
    fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    logger.info(`wrote ${manifest.chunks} chunks from ${pages} pages to ${outputDir}`)
    built.clear()
  })
}

module.exports.sectionize = sectionize
module.exports.chunkPage = chunkPage
