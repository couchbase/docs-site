// run with Mocha: npx mocha test/test-chunks-json.js
const assert = require('assert')
const { sectionize, chunkPage } = require('../lib/chunks-json')

// the shape Asciidoctor produces for an article body
const html = `
<div id="preamble"><div class="sectionbody">
<div class="paragraph"><p>Intro to buckets.</p></div>
</div></div>
<div class="sect1"><h2 id="create"><a class="anchor" href="#create"></a>Create a bucket</h2>
<div class="sectionbody">
<div class="paragraph"><p>Use the UI or the CLI.</p></div>
<div class="sect2"><h3 id="create-cli">With the CLI</h3>
<div class="listingblock"><div class="content"><pre class="highlight"><code class="language-console">couchbase-cli bucket-create -c localhost</code></pre></div></div>
<div class="sect3"><h4 id="flags">Flags</h4>
<div class="paragraph"><p>Flags stay with the CLI section.</p></div>
</div>
</div>
</div></div>
<div class="sect1"><h2 id="delete">Delete a bucket</h2>
<div class="sectionbody">
<div class="paragraph"><p>Deleting is permanent.</p></div>
</div></div>`

const page = {
  html,
  url: '/server/current/manage/buckets.html',
  title: 'Manage Buckets',
  product: 'server',
  version: '8.0',
  meta: { product: 'server', version: '8.0', is_latest: true, trust_tier: 'official' },
}

describe('chunks-json', function () {
  it('splits at h2 and h3, keeps h4 inside its parent', function () {
    const sections = sectionize(html)
    assert.deepEqual(sections.map((s) => s.anchor), ['', 'create', 'create-cli', 'delete'])
    assert.deepEqual(sections[2].headings, ['Create a bucket', 'With the CLI'])
    assert.deepEqual(sections[3].headings, ['Delete a bucket'])
    assert.equal(sections[2].blocks.length, 3) // listing, h4, paragraph
  })

  it('emits one document per section with page metadata and anchored URLs', function () {
    const chunks = chunkPage(page)
    assert.equal(chunks.length, 4)
    assert.equal(chunks[0].url, '/server/current/manage/buckets.html')
    assert.equal(chunks[2].url, '/server/current/manage/buckets.html#create-cli')
    assert.match(chunks[2].text, /couchbase-cli bucket-create/)
    assert.match(chunks[2].text, /Flags stay with the CLI section/)
    for (const c of chunks) {
      assert.equal(c.type, 'chunk')
      assert.equal(c.product, 'server')
      assert.equal(c.is_latest, true)
      assert.equal(c.page_title, 'Manage Buckets')
      assert.match(c.id, /^chunk::[0-9a-f]{24}$/)
    }
  })

  it('gives stable ids and a hash that follows the text', function () {
    const a = chunkPage(page)
    const b = chunkPage({ ...page, html: html.replace('permanent', 'final') })
    assert.deepEqual(a.map((c) => c.id), b.map((c) => c.id))
    assert.equal(a[0].content_hash, b[0].content_hash)
    assert.notEqual(a[3].content_hash, b[3].content_hash)
  })

  it('keeps ids unique when headings have no id, and drops heading-only chunks', function () {
    const noIds = `<div class="sect1"><h2>One</h2><div class="sectionbody"><p>first</p></div></div>
      <div class="sect1"><h2>Two</h2><div class="sectionbody"><h6></h6></div></div>
      <div class="sect1"><h2>Three</h2><div class="sectionbody"><p>third</p></div></div>`
    const chunks = chunkPage({ ...page, html: noIds })
    assert.deepEqual(chunks.map((c) => c.headings[0]), ['One', 'Three'])
    assert.equal(new Set(chunks.map((c) => c.id)).size, 2)
  })

  it('cuts a single oversized block at line ends', function () {
    const rows = Array.from({ length: 200 }, (_, i) => `<tr><td>setting ${i}</td><td>${'x'.repeat(40)}</td></tr>`).join('')
    const table = `<div class="sect1"><h2 id="t">T</h2><div class="sectionbody"><table><tbody>${rows}</tbody></table></div></div>`
    const chunks = chunkPage({ ...page, html: table }, { maxChars: 500 })
    assert.ok(chunks.length > 1)
    assert.ok(chunks.every((c) => c.text.length <= 2000))
    assert.match(chunks.at(-1).text, /setting 199/)
  })

  it('splits a long section into parts without cutting a block', function () {
    const para = (n) => `<div class="paragraph"><p>${'word '.repeat(60)}${n}</p></div>`
    const long = `<div class="sect1"><h2 id="long">Long</h2><div class="sectionbody">${[1, 2, 3, 4].map(para).join('')}</div></div>`
    const chunks = chunkPage({ ...page, html: long }, { maxChars: 700 })
    assert.equal(chunks.length, 2)
    assert.deepEqual(chunks.map((c) => c.part), [0, 1])
    assert.notEqual(chunks[0].id, chunks[1].id)
    assert.ok(chunks[0].text.endsWith('2'))
  })
})
