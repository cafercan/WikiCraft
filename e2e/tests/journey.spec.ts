// One journey through a fresh WikiCraft: setup, spaces, editing, collaboration, comments,
// search, sharing, export, two-factor sign-in and accessibility. Tests run in order and build
// on each other.

import { readFileSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import AxeBuilder from '@axe-core/playwright'
import { expect, firefox, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'

const OWNER = { name: 'Olivia Owner', email: 'olivia@e2e.test', password: 'correct horse battery' }
const MEMBER = { name: 'Max Member', email: 'max@e2e.test', password: 'password-123' }
const FIONA = { name: 'Fiona Firefox', email: 'fiona@e2e.test', password: 'firefox-pass-1' }

test.describe.configure({ mode: 'serial' })

let ownerState: Awaited<ReturnType<BrowserContext['storageState']>>
let pageUrl = ''
let pageId = ''

async function login(browser: Browser, who: { email: string; password: string }) {
  // (a browser launched by a test, like Firefox below, doesn't get the configured address)
  const ctx = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  const p = await ctx.newPage()
  await p.goto('/login')
  await p.locator('input[autocomplete=username]').fill(who.email)
  await p.locator('input[type=password]').fill(who.password)
  await p.getByRole('button', { name: 'Log in' }).click()
  await p.waitForURL('/')
  return p
}

function totp(secretB32: string, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const c of secretB32.replace(/\s|=/g, '').toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(c)
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30) + offset))
  const h = createHmac('sha1', Buffer.from(bytes)).update(counter).digest()
  const o = h[h.length - 1] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

async function drawBoardShape(page: Page, tool: string, x: number, y: number) {
  await page.getByTestId(`toolbar-${tool}`).locator('..').click()
  const canvas = page.getByRole('region', { name: 'Whiteboard' }).locator('canvas.interactive')
  const bounds = (await canvas.boundingBox())!
  await page.mouse.move(bounds.x + x, bounds.y + y)
  await page.mouse.down()
  await page.mouse.move(bounds.x + x + 75, bounds.y + y + 60, { steps: 4 })
  await page.mouse.up()
}

test('first-run setup creates the workspace and its owner', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Welcome to WikiCraft' })).toBeVisible()
  const field = (label: string) => page.locator('.field', { hasText: label }).locator('input')
  await field('Workspace name').fill('E2E Corp')
  await field('Your name').fill(OWNER.name)
  await field('E-mail').fill(OWNER.email)
  await field('Password').fill(OWNER.password)
  await page.getByRole('button', { name: 'Create workspace' }).click()
  // the app shell (sidebar) only renders once signed in
  await expect(page.locator('.sidebar')).toBeVisible({ timeout: 20_000 })
  ownerState = await page.context().storageState()
})

test('owner creates a space and a page with rich content', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces')
  await page.getByRole('button', { name: 'Create space' }).first().click()
  await page.getByPlaceholder('e.g. Engineering').fill('Product')
  await page.locator('.modal').getByRole('button', { name: 'Create space' }).click()
  await page.waitForURL(/\/spaces\/PRODUCT/)

  // a page through the API (stable), then content through the editor
  const created = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Roadmap 2027' }) })
    return (await r.json()).id as string
  })
  pageId = created
  pageUrl = `/pages/${created}`
  // pages open ready for editing (the workspace default)
  await page.goto(pageUrl)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  // the address bar shows the readable address
  await expect(page).toHaveURL(/\/wiki\/PRODUCT\/roadmap-2027$/)
  await editor.click()
  await page.keyboard.type('Our plan for the year: ship the mobile app.')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/info', { delay: 30 })
  await page.keyboard.press('Enter')
  await page.keyboard.type('Dates are estimates.')
  await expect(page.locator('.callout .callout-icon svg')).toBeVisible()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/table', { delay: 30 })
  await page.keyboard.press('Enter')
  await expect(page.locator('.table-menu')).toBeVisible()
  await page.keyboard.type('Quarter')
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false')
  // the content survives a reload (persisted by the collaboration server)
  await page.waitForTimeout(3000)
  await page.reload()
  await expect(page.locator('.ProseMirror')).toContainText('ship the mobile app', { timeout: 20_000 })
  await expect(page.locator('.ProseMirror table')).toContainText('Quarter')
  await ctx.close()
})

test('links can be opened, changed and removed while editing', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  await ctx.route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Example</title>' }))
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Useful links' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('Example site')
  await page.keyboard.press('Shift+Home')
  // an address typed without a scheme links to the other site, not to a path on the wiki
  await page.locator('.floating-menu .bubble').getByRole('button', { name: 'Link', exact: true }).click()
  const dialog = page.locator('.modal')
  await expect(dialog.getByLabel('Link text')).toHaveValue('Example site')
  await dialog.getByLabel('Address').fill('javascript:alert(1)')
  await expect(dialog.getByRole('button', { name: 'Insert', exact: true })).toBeDisabled()
  await dialog.getByLabel('Address').fill('example.com/docs')
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  const link = editor.locator('a', { hasText: 'Example site' })
  await expect(link).toHaveAttribute('href', 'https://example.com/docs')

  // a click puts the cursor into the link; its menu shows the address and opens it
  await link.click()
  const menu = page.locator('.link-menu')
  await expect(menu).toBeVisible()
  await expect(menu.locator('.link-menu-url')).toHaveText('https://example.com/docs')
  const [opened] = await Promise.all([ctx.waitForEvent('page'), menu.getByRole('button', { name: 'Open link' }).click()])
  await expect(opened).toHaveURL('https://example.com/docs')
  await opened.close()

  await menu.getByRole('button', { name: 'Edit link' }).click()
  await expect(dialog.getByLabel('Address')).toHaveValue('https://example.com/docs')
  await dialog.getByLabel('Address').fill('https://example.com/other')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(link).toHaveAttribute('href', 'https://example.com/other')
  await link.click()
  await menu.getByRole('button', { name: 'Remove link' }).click()
  await expect(editor.locator('a')).toHaveCount(0)
  await expect(editor).toContainText('Example site')
  await expect(menu).toBeHidden()
  await ctx.close()
})

test('an image is replaced by a link that opens it', async ({ browser }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const add = async (data: object) => (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', ...data } })).json()).id as string
  const holder = await add({ title: 'Picture holder' })
  const [file] = await (await ctx.request.post(`/api/pages/${holder}/attachments`, { headers, multipart: { file: { name: 'dot.png', mimeType: 'image/png', buffer: png } } })).json()
  const src = `/api/attachments/${file.id}/content`
  const image = { type: 'image', attrs: { src, alt: 'dot.png', width: 100 } }
  const id = await add({ title: 'A picture as a link', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See ' }, image, { type: 'text', text: ' for more' }] }] } })
  await page.goto(`/pages/${id}`)
  const img = page.locator('.ProseMirror[contenteditable="true"] .image-frame img')
  await img.click({ position: { x: 75, y: 65 }, timeout: 20_000 })
  await page.locator('.image-toolbar').getByRole('button', { name: /Show as a link/ }).click()
  await expect(img).toHaveCount(0)
  const a = page.locator(`.ProseMirror a[href="${src}"]`)
  await expect(a).toHaveText('dot.png')
  await expect(page.locator('.ProseMirror')).toContainText('See dot.png for more')
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  const [opened] = await Promise.all([ctx.waitForEvent('page'), a.click()])
  await expect(opened).toHaveURL(new RegExp(`${src}$`))
  await ctx.close()
})

test('the link dialog links pages, files and headings, and sets the link text (#40)', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const [id, other] = await page.evaluate(async () => {
    const headers = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    const add = async (body: object) => (await (await fetch('/api/pages', { method: 'POST', headers, body: JSON.stringify({ spaceKey: 'PRODUCT', ...body }) })).json()).id as string
    return [await add({ title: 'Link sources', markdown: '## Budget\n\nSee **bold words** here' }), await add({ title: 'Zeppelin handbook' })]
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  const dialog = page.locator('.modal')
  const insert = dialog.getByRole('button', { name: 'Insert', exact: true })
  const openDialog = async () => {
    await page.locator('.editor-toolbar').getByRole('button', { name: 'Link', exact: true }).click()
    await expect(dialog).toBeVisible()
  }

  // a page found by search, limited to its space; without a text its title is shown
  // right after loading, the editor can have focus before the click has moved its cursor
  await expect(async () => {
    await editor.getByText('here').click()
    await page.keyboard.press('End')
    const at = await editor.evaluate((el) => (el as unknown as { editor: { state: { selection: { $from: { parent: { textContent: string } } } } } }).editor.state.selection.$from.parent.textContent)
    expect(at).toBe('See bold words here')
  }).toPass({ timeout: 10_000 })
  await page.keyboard.press('Enter')
  await openDialog()
  await dialog.getByRole('button', { name: 'Pages' }).click()
  await dialog.getByLabel('Space', { exact: true }).selectOption('PRODUCT')
  await dialog.getByRole('searchbox').fill('Zeppelin')
  await dialog.getByRole('button', { name: /Zeppelin handbook/ }).click({ timeout: 15_000 })
  await insert.click()
  await expect(editor.locator(`a[href="/pages/${other}"]`)).toHaveText('Zeppelin handbook')
  // typing goes on after the link, not in it
  await page.keyboard.type('next')
  await expect(editor).toContainText('Zeppelin handbook next')
  await expect(editor.locator(`a[href="/pages/${other}"]`)).toHaveText('Zeppelin handbook')

  // a heading, with a text of its own
  await openDialog()
  await dialog.getByRole('button', { name: 'Headings' }).click()
  await dialog.getByRole('button', { name: 'Budget' }).click()
  await dialog.getByLabel('Link text').fill('the money')
  await insert.click()
  await expect(editor.locator('a', { hasText: 'the money' })).toHaveAttribute('href', /^#.*budget/i)

  // a file uploaded from the dialog
  await openDialog()
  await dialog.getByRole('button', { name: 'Files' }).click()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), dialog.getByRole('button', { name: 'Upload file' }).click()])
  await chooser.setFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('the plan') })
  await expect(dialog.getByRole('button', { name: /plan\.txt/ })).toHaveAttribute('aria-pressed', 'true')
  await insert.click()
  await expect(editor.locator('a', { hasText: 'plan.txt' })).toHaveAttribute('href', /^\/api\/attachments\/.+\/content$/)

  // a new link text replaces the old one and keeps its formatting
  await editor.locator('strong').dblclick()
  await openDialog()
  await dialog.getByLabel('Address').fill('https://example.com/a')
  await insert.click()
  const bold = editor.locator('a[href="https://example.com/a"]')
  await bold.click()
  await page.locator('.link-menu').getByRole('button', { name: 'Edit link' }).click()
  await dialog.getByLabel('Link text').fill('strong')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(bold).toHaveText('strong')
  await expect(editor.locator('strong a, a strong')).toHaveCount(1)
  await openDialog()
  const { violations } = await new AxeBuilder({ page }).include('.modal').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(violations.map((v) => v.id)).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await ctx.close()
})

test('an image dragged to another table cell moves, in Chromium and Firefox', async ({ browser }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const ff = await firefox.launch()
  try {
    for (const b of [browser, ff]) {
      const ctx = await b.newContext({ baseURL: test.info().project.use.baseURL, storageState: ownerState })
      const page = await ctx.newPage()
      const headers = { 'x-wikicraft': '1' }
      const add = async (data: object) => (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', ...data } })).json()).id as string
      const holder = await add({ title: 'Picture holder' })
      const [file] = await (await ctx.request.post(`/api/pages/${holder}/attachments`, { headers, multipart: { file: { name: 'dot.png', mimeType: 'image/png', buffer: png } } })).json()
      const src = `/api/attachments/${file.id}/content`
      const image = { type: 'image', attrs: { src, alt: 'dot.png', width: 100 } }
      const cell = (...content: object[]) => ({ type: 'tableCell', content: [{ type: 'paragraph', content }] })
      const id = await add({ title: 'Pictures in a table', content: { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell(image), cell({ type: 'text', text: 'here' })] }] }] } })
      await page.goto(`/pages/${id}`)
      const cells = page.locator('.ProseMirror[contenteditable="true"] td')
      const img = page.locator('.ProseMirror .image-frame img')
      await expect(cells.first().locator('.image-frame img')).toBeVisible({ timeout: 20_000 })
      // selected first: that is when a browser would drop a copy
      await img.click({ position: { x: 75, y: 65 } })
      await expect(page.locator('.image-toolbar')).toBeVisible()
      const from = (await img.boundingBox())!
      const to = (await page.getByText('here', { exact: true }).boundingBox())!
      await page.mouse.move(from.x + 75, from.y + 65)
      await page.mouse.down()
      await page.mouse.move(from.x + 90, from.y + 67, { steps: 3 })
      await page.mouse.move(to.x + to.width - 1, to.y + 8, { steps: 8 })
      await page.mouse.up()
      await expect(cells.nth(1).locator('.image-frame')).toHaveCount(1)
      await expect(img).toHaveCount(1)
      await ctx.close()
    }
  } finally {
    await ff.close()
  }
})

test('lists go into every selected table cell', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Team duties' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/table', { delay: 30 })
  await page.keyboard.press('Enter')
  const cell = (row: number, col: number) => editor.locator('table tr').nth(row).locator('td').nth(col)
  for (const row of [1, 2]) {
    for (const col of [0, 1, 2]) {
      await cell(row, col).click()
      await page.keyboard.type(`r${row}c${col}`)
    }
  }
  const select = async (from: Locator, to: Locator) => {
    const a = (await from.boundingBox())!
    const b = (await to.boundingBox())!
    await page.mouse.move(a.x + 20, a.y + 15)
    await page.mouse.down()
    await page.mouse.move(b.x + 20, b.y + 15, { steps: 6 })
    await page.mouse.up()
  }
  const bullets = page.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name: 'Bullet list', exact: true })

  // the third column: both of its cells get a list, the others stay as they are
  await select(cell(1, 2), cell(2, 2))
  await expect(editor.locator('td.selectedCell')).toHaveCount(2)
  await bullets.click()
  await expect(cell(1, 2).locator('ul > li')).toHaveText('r1c2')
  await expect(cell(2, 2).locator('ul > li')).toHaveText('r2c2')
  await expect(editor.locator('td ul')).toHaveCount(2)
  // again: the lists become paragraphs
  await bullets.click()
  await expect(editor.locator('td ul')).toHaveCount(0)
  await expect(cell(2, 2).locator('p')).toHaveText('r2c2')

  // a whole row, by keyboard
  await select(cell(1, 0), cell(1, 2))
  await page.keyboard.press('ControlOrMeta+Shift+7')
  for (const col of [0, 1, 2]) await expect(cell(1, col).locator('ol > li')).toHaveText(`r1c${col}`)
  await expect(editor.locator('td ol')).toHaveCount(3)
  await ctx.close()
})

test('the menus of an image and of a table stay inside the page on a narrow window', async ({ browser }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const ctx = await browser.newContext({ storageState: ownerState, viewport: { width: 900, height: 720 } })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const add = async (data: object) => (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', ...data } })).json()).id as string
  const holder = await add({ title: 'Picture holder' })
  const [file] = await (await ctx.request.post(`/api/pages/${holder}/attachments`, { headers, multipart: { file: { name: 'dot.png', mimeType: 'image/png', buffer: png } } })).json()
  const src = `/api/attachments/${file.id}/content`
  const image = { type: 'image', attrs: { src, alt: 'dot.png', width: 100 } }
  const cell = (...content: object[]) => ({ type: 'tableCell', content: [{ type: 'paragraph', content }] })
  const id = await add({ title: 'Pictures at the edge', content: { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [cell(image), cell({ type: 'text', text: 'middle' }), cell(image)] }] }] } })
  await page.goto(`/pages/${id}`)
  await expect(page.locator('.ProseMirror[contenteditable="true"] .image-frame img')).toHaveCount(2, { timeout: 20_000 })
  for (const width of [900, 1280]) {
    await page.setViewportSize({ width, height: 720 })
    for (const n of [0, 1]) {
      await page.locator('.ProseMirror .image-frame').nth(n).click({ position: { x: 75, y: 65 } })
      for (const menu of ['.image-toolbar', '.table-menu']) {
        await expect(page.locator(menu)).toBeVisible()
        await expect(async () => {
          const area = (await page.locator('.main').boundingBox())!
          const bar = (await page.locator(menu).boundingBox())!
          expect(bar.x, menu).toBeGreaterThanOrEqual(area.x)
          expect(bar.x + bar.width, menu).toBeLessThanOrEqual(area.x + area.width)
        }).toPass({ timeout: 5000 })
      }
    }
  }
  await ctx.close()
})

test('with fixed column widths, resizing a column resizes the table', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Releases' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/table', { delay: 30 })
  await page.keyboard.press('Enter')
  const table = editor.locator('table')
  const wrapper = editor.locator('.tableWrapper')
  const head = (col: number) => table.locator('tr').first().locator('th').nth(col)
  const width = async (l: Locator) => (await l.boundingBox())!.width
  /** drags the right border of a column of the header row */
  const drag = async (col: number, dx: number) => {
    const box = (await head(col).boundingBox())!
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2)
    await expect(editor.locator('.column-resize-handle').first()).toBeVisible()
    await page.mouse.down()
    await page.mouse.move(box.x + box.width - 2 + dx, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
  }
  const page0 = await width(wrapper)
  // by default the table fills the page: narrowing a column widens the others
  expect(Math.abs((await width(table)) - page0)).toBeLessThan(3)
  const first = await width(head(0))
  await drag(0, -40)
  await expect.poll(() => width(head(0))).toBeLessThan(first - 30)
  expect(Math.abs((await width(table)) - page0)).toBeLessThan(3)

  const fixed = page.locator('.table-menu').getByRole('button', { name: 'Fixed column widths' })
  await fixed.click()
  await expect(fixed).toHaveAttribute('aria-pressed', 'true')
  const [a, b, c] = [await width(head(0)), await width(head(1)), await width(head(2))]
  await drag(0, -60)
  await expect.poll(() => width(head(0))).toBeLessThan(a - 50)
  expect(Math.abs((await width(head(1))) - b)).toBeLessThan(3)
  expect(Math.abs((await width(head(2))) - c)).toBeLessThan(3)
  expect(await width(table)).toBeLessThan(page0 - 50)

  // wider than the page: the table scrolls sideways
  await drag(2, 400)
  await expect.poll(() => wrapper.evaluate((w) => w.scrollWidth - w.clientWidth)).toBeGreaterThan(200)
  // a new column gets a width of its own, the others keep theirs
  const before = await width(table)
  await head(2).click()
  await page.locator('.table-menu').getByRole('button', { name: 'Insert column right' }).click()
  await expect(table.locator('tr').first().locator('th')).toHaveCount(4)
  await expect.poll(() => width(table)).toBeGreaterThan(before + 20)

  // the widths are kept with the page
  const widths = await table.locator('tr').first().locator('th').evaluateAll((cells) => cells.map((c) => Math.round(c.getBoundingClientRect().width)))
  await page.waitForTimeout(3000)
  await page.reload()
  await expect(page.locator('.ProseMirror table')).toBeVisible({ timeout: 20_000 })
  await expect
    .poll(() => page.locator('.ProseMirror table tr').first().locator('th').evaluateAll((cells) => cells.map((c) => Math.round(c.getBoundingClientRect().width))))
    .toEqual(widths)

  // off: the columns share the page again
  await page.locator('.ProseMirror[contenteditable="true"] th').first().click()
  await page.locator('.table-menu').getByRole('button', { name: 'Fixed column widths' }).click()
  await expect.poll(async () => Math.abs((await width(page.locator('.ProseMirror table'))) - page0)).toBeLessThan(3)
  await ctx.close()
})

test('a table wider than the page has a scrollbar that stays in view', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const id = await page.evaluate(async () => {
    const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
    const table = (rows: number, cols: number) => ({
      type: 'table',
      content: Array.from({ length: rows }, (_, r) => ({
        type: 'tableRow',
        content: Array.from({ length: cols }, (_, c) => ({ type: r ? 'tableCell' : 'tableHeader', attrs: { colwidth: [200] }, content: [p(`r${r}c${c}`)] })),
      })),
    })
    const content = { type: 'doc', content: [p('Above'), table(5, 12), p('Between'), table(60, 12), p('Below'), table(2, 2), p('End')] }
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Wide tables', content }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  // the small table has none
  const bars = page.locator('.table-scrollbar')
  await expect(bars).toHaveCount(2)
  const short = editor.locator('.tableWrapper').first()
  const long = editor.locator('.tableWrapper').nth(1)
  const gap = async () => (await bars.first().boundingBox())!.y - (await short.boundingBox().then((b) => b!.y + b!.height))
  await expect.poll(async () => Math.abs(await gap())).toBeLessThan(2)

  // it follows when the text above grows
  await editor.getByText('Above').click()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect.poll(async () => Math.abs(await gap())).toBeLessThan(2)

  // and when something appears above the page, like the toolbar
  await editor.evaluate((el) => {
    const box = document.createElement('div')
    box.id = 'above'
    box.style.height = '50px'
    el.closest('.main')!.querySelector('.ProseMirror')!.parentElement!.before(box)
  })
  await expect.poll(async () => Math.abs(await gap())).toBeLessThan(2)
  await page.locator('#above').evaluate((el) => el.remove())
  await expect.poll(async () => Math.abs(await gap())).toBeLessThan(2)

  // the long table goes on below the window: its scrollbar is at the bottom of it, and can be dragged
  await editor.getByText('Between').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await expect(bars.nth(1)).toBeVisible()
  const box = (await bars.nth(1).boundingBox())!
  expect(Math.round(box.y + box.height)).toBe(page.viewportSize()!.height)
  const thumb = (await bars.nth(1).locator('.table-scrollbar-thumb').boundingBox())!
  await page.mouse.move(thumb.x + 10, thumb.y + 4)
  await page.mouse.down()
  await page.mouse.move(thumb.x + 2000, thumb.y + 4, { steps: 5 })
  await page.mouse.up()
  expect(await long.evaluate((el) => el.scrollWidth - el.clientWidth - el.scrollLeft)).toBeLessThan(2)
  expect(await short.evaluate((el) => el.scrollLeft)).toBe(0)

  // gone with the page
  await page.getByRole('link', { name: 'Product', exact: false }).first().click()
  await expect(bars).toHaveCount(0)
  await ctx.close()
})

test('opening a page from the tree expands its child pages, unless the profile says no', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const add = async (title: string, parentId: string | null, kind = 'page') => {
    const r = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title, parentId, kind } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const top = await add('Tree top', null)
  const middle = await add('Tree middle', top)
  const leaf = await add('Tree leaf', middle)
  const folder = await add('Tree folder', null, 'folder')
  await add('Tree filed', folder)
  const row = (title: string) => page.locator('.tree-row').filter({ hasText: title })
  const openTitle = async (title: string) => {
    await row(title).locator('.title').click()
    await expect(row(title)).toHaveClass(/active/)
  }

  // as it always was: a click on the title shows the child pages
  await page.goto('/spaces/PRODUCT')
  await openTitle('Tree top')
  await expect(row('Tree middle')).toBeVisible()

  await page.goto('/settings')
  const setting = page.getByLabel('Expand child pages when I open a page from the page tree')
  await expect(setting).toBeChecked()
  await setting.click()
  await expect(setting).not.toBeChecked()

  // only the arrow shows and hides them, for folders too
  await page.goto('/spaces/PRODUCT')
  await openTitle('Tree top')
  await expect(row('Tree middle')).toHaveCount(0)
  await openTitle('Tree folder')
  await expect(row('Tree filed')).toHaveCount(0)
  await row('Tree top').locator('.caret').click()
  await expect(row('Tree middle')).toBeVisible()
  await expect(row('Tree folder')).toHaveClass(/active/)
  await openTitle('Tree top')
  await expect(row('Tree middle')).toBeVisible()

  // the parents of a page are open because of it, and stay so on the way up and elsewhere
  await page.goto(`/pages/${leaf}`)
  await expect(row('Tree leaf')).toBeVisible()
  await openTitle('Tree middle')
  await expect(row('Tree leaf')).toBeVisible()
  await openTitle('Tree top')
  await expect(row('Tree leaf')).toBeVisible()
  await openTitle('Tree folder')
  await expect(row('Tree leaf')).toBeVisible()

  await page.goto('/settings')
  await setting.click()
  await expect(setting).toBeChecked()
  for (const id of [leaf, middle, top, folder]) await ctx.request.delete(`/api/pages/${id}`, { headers: { 'x-wikicraft': '1' } })
  await ctx.close()
})

test('the sidebar can be hidden, and stays so after a reload', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  const sidebar = page.locator('.sidebar')
  await expect(sidebar).toBeVisible()
  await page.getByRole('button', { name: 'Hide the sidebar' }).click()
  await expect(sidebar).toBeHidden()
  expect((await page.locator('.main').boundingBox())!.x).toBe(0)
  await page.reload()
  await expect(page.locator('.main')).toBeVisible()
  await expect(sidebar).toBeHidden()
  await page.keyboard.press('Control+\\')
  await expect(sidebar).toBeVisible()
  await ctx.close()
})

test('whiteboards open directly from Create and the page tree', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Start as a private draft: only you see it until you publish it' }).uncheck()
  await page.getByRole('button', { name: 'Whiteboard A page that opens directly on its canvas' }).click()
  await page.getByRole('button', { name: 'Blank whiteboard Start from scratch' }).click()
  const title = page.getByRole('textbox', { name: 'Whiteboard title' })
  await title.fill('Workshop board')
  await title.press('Enter')
  await expect(page).toHaveURL(/\/wiki\/PRODUCT\/workshop-board$/)
  const canvas = page.getByRole('region', { name: 'Whiteboard' })
  await drawBoardShape(page, 'rectangle', 260, 180)
  const stored = await page.request.get(`/api/resolve?space=PRODUCT&title=${encodeURIComponent('Workshop board')}`)
  const boardId = (await stored.json()).pageId
  const drawing = async () => {
    const board = await (await page.request.get(`/api/pages/${boardId}`)).json()
    return board.content.content[0].attrs
  }
  const previewedShape = async () => {
    const attrs = await drawing()
    return attrs.preview ? JSON.parse(attrs.scene).elements[0].type : null
  }
  await expect.poll(previewedShape).toBe('rectangle')
  await canvas.locator('canvas.interactive').click({ position: { x: 261, y: 208 } })
  await page.keyboard.press('Delete')
  await expect.poll(async () => (await drawing()).scene ?? null).toBeNull()
  await page.keyboard.press('Control+z')
  await expect.poll(previewedShape).toBe('rectangle')
  const html = await page.request.get(`/api/pages/${boardId}/export?format=html`)
  expect(await html.text()).toContain('<img src="data:image/png;base64,')
  const interactiveCanvas = canvas.locator('canvas.interactive')
  // Excalidraw accepts a paste only while the board has focus and the pointer is over a canvas.
  await interactiveCanvas.click({ position: { x: 380, y: 250 } })
  await interactiveCanvas.evaluate(async (target) => {
    const source = document.createElement('canvas')
    source.width = source.height = 16
    const ctx = source.getContext('2d')!
    ctx.fillStyle = 'red'
    ctx.fillRect(0, 0, 16, 16)
    const image = await new Promise<Blob>((resolve) => source.toBlob((blob) => resolve(blob!), 'image/png'))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([image], 'note.png', { type: 'image/png' }))
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  let filename = ''
  await expect.poll(async () => {
    const board = await (await page.request.get(`/api/pages/${boardId}`)).json()
    filename = Object.values<string>(JSON.parse(board.content.content[0].attrs.scene).files)[0] ?? ''
    return filename
  }).toMatch(/^whiteboard-image-.*\.png$/)
  const attachments = await (await page.request.get(`/api/pages/${boardId}/attachments`)).json() as { filename: string; id: string }[]
  const image = attachments.find((a) => a.filename === filename)!
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()

  const row = page.locator('.tree-row').filter({ hasText: 'Workshop board' })
  await expect(row.locator(':scope > .lucide-presentation')).toBeVisible()
  const childAdd = row.getByRole('button', { name: 'Add child item' })
  await childAdd.focus()
  await childAdd.press('Enter')
  const childMenu = row.getByRole('group', { name: 'Add child item' })
  await expect(childMenu.getByRole('button', { name: 'Page', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(childMenu).toBeHidden()
  await expect(childAdd).toBeFocused()
  await childAdd.press('Enter')
  const childCreated = page.waitForResponse((r) => r.url().endsWith('/api/pages') && r.request().method() === 'POST')
  await childMenu.getByRole('button', { name: 'Whiteboard', exact: true }).click()
  const child = await childCreated
  expect(child.ok()).toBeTruthy()
  expect(child.request().postDataJSON()).toMatchObject({ parentId: boardId, kind: 'whiteboard' })
  await expect(title).toHaveValue('Untitled')
  await expect(canvas.locator('canvas').first()).toBeVisible()
  const loaded = page.waitForResponse((r) => r.url().endsWith(`/attachments/${image.id}/content`))
  await row.click()
  expect((await loaded).ok()).toBeTruthy()
  await expect(title).toHaveValue('Workshop board')
  await expect(canvas.locator('canvas').first()).toBeVisible()
  await expect(page.getByTestId('toolbar-rectangle')).toBeAttached()
  await expect(page.locator('.ProseMirror')).toHaveCount(0)

  await page.getByRole('button', { name: 'Add item at top level' }).click()
  const rootMenu = page.getByRole('group', { name: 'Add item at top level' })
  await expect(rootMenu.getByRole('button', { name: 'Whiteboard', exact: true })).toBeVisible()
  const rootCreated = page.waitForResponse((r) => r.url().endsWith('/api/pages') && r.request().method() === 'POST')
  await rootMenu.getByRole('button', { name: 'Page', exact: true }).click()
  const rootPage = await rootCreated
  expect(rootPage.ok()).toBeTruthy()
  expect(rootPage.request().postDataJSON()).toMatchObject({ parentId: null, kind: 'page' })
  await expect(page.locator('.ProseMirror').first()).toBeVisible()
  await ctx.close()
})

test('a retrospective starts with its own editable whiteboard scene', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const createRetro = async (name: string) => {
    await page.goto(pageUrl)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Start as a private draft: only you see it until you publish it' }).uncheck()
    await page.getByRole('button', { name: 'Whiteboard A page that opens directly on its canvas' }).click()
    await page.getByRole('button', { name: /^Retrospective / }).click()
    const title = page.getByRole('textbox', { name: 'Whiteboard title' })
    await title.fill(name)
    await title.press('Enter')
    await expect(page).toHaveURL(new RegExp(`/wiki/PRODUCT/${name.toLowerCase().replaceAll(' ', '-')}$`))
    const resolved = await page.request.get(`/api/resolve?space=PRODUCT&title=${encodeURIComponent(name)}`)
    expect(resolved.ok()).toBe(true)
    return (await resolved.json()).pageId as string
  }
  const elements = async (id: string) => {
    const board = await (await page.request.get(`/api/pages/${id}`)).json()
    return (JSON.parse(board.content.content[0].attrs.scene).elements as { id: string; type: string; text?: string }[])
  }
  const first = await createRetro('Workshop retro one')
  const original = await elements(first)
  expect(original.filter((e) => e.type === 'rectangle')).toHaveLength(3)
  expect(original.filter((e) => e.type === 'text').map((e) => e.text)).toEqual(['Retrospective', 'What went well?', 'What could be improved?', 'Action items'])
  await page.reload()
  await drawBoardShape(page, 'ellipse', 210, 290)
  await expect.poll(async () => (await elements(first)).filter((e) => e.type === 'ellipse')).toHaveLength(1)

  const second = await createRetro('Workshop retro two')
  const fresh = await elements(second)
  expect(fresh.map(({ type, text }) => ({ type, text }))).toEqual(original.map(({ type, text }) => ({ type, text })))
  expect(fresh.map((e) => e.id)).not.toEqual(original.map((e) => e.id))
  await ctx.close()
})

test('three whiteboard editors merge changes after a connection drops', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const owner = await ctx.newPage()
  await owner.addInitScript(() => {
    const fillText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (this.canvas.classList.contains('interactive')) this.canvas.dataset.lastLabel = text
      return fillText.call(this, text, ...args)
    }
  })
  const colleagues = ['Ana', 'Ben'].map((name) => ({ name, email: `${name.toLowerCase()}-board@e2e.test`, password: 'whiteboard-pass-123' }))
  for (const who of colleagues) {
    const user = await owner.request.post('/api/users', { headers: { 'x-wikicraft': '1' }, data: { ...who, role: 'member' } })
    expect(user.status()).toBe(201)
  }
  const created = await owner.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Live board', kind: 'whiteboard' } })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const [ana, ben] = await Promise.all(colleagues.map((who) => login(browser, who)))
  let offline = false
  const sockets: { close: () => Promise<void> }[] = []
  await ben.routeWebSocket(/\/collab$/, (ws) => {
    if (offline) return void ws.close()
    ws.connectToServer()
    sockets.push(ws)
  })
  for (const editor of [owner, ana, ben]) {
    await editor.goto(`/pages/${id}`)
    await expect(editor.getByTestId('toolbar-rectangle')).toBeAttached()
  }
  const anaCanvas = (await ana.locator('canvas.interactive').boundingBox())!
  await ana.mouse.move(anaCanvas.x + 350, anaCanvas.y + 170, { steps: 5 })
  await expect(owner.locator('canvas.interactive')).toHaveAttribute('data-last-label', 'Ana')
  offline = true
  await Promise.all(sockets.splice(0).map((socket) => socket.close()))
  await expect(ben.getByText('Reconnecting…', { exact: true })).toBeVisible()
  await Promise.all([
    drawBoardShape(owner, 'rectangle', 220, 180),
    drawBoardShape(ana, 'ellipse', 370, 180),
    drawBoardShape(ben, 'diamond', 520, 180),
  ])
  const shapes = async () => {
    const board = await (await owner.request.get(`/api/pages/${id}`)).json()
    const scene = board.content.content[0].attrs.scene
    return scene ? JSON.parse(scene).elements.map((e: { type: string }) => e.type).sort() : []
  }
  await expect.poll(shapes).toEqual(['ellipse', 'rectangle'])
  offline = false
  await expect.poll(shapes, { timeout: 20_000 }).toEqual(['diamond', 'ellipse', 'rectangle'])
  await expect(ben.getByText('Reconnecting…', { exact: true })).toHaveCount(0)
  await ana.context().close()
  await ben.context().close()
  await ctx.close()
})

test('sticky notes stay bound to their text and sync to another editor', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const created = await page.request.post('/api/pages', {
    headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Sticky note board', kind: 'whiteboard' },
  })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  const colleague = await login(browser, { name: 'Ana', email: 'ana-board@e2e.test', password: 'whiteboard-pass-123' })
  await colleague.addInitScript(() => {
    const drawText = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      if (text === 'Shorter demos') document.documentElement.dataset.stickyNoteSeen = 'true'
      drawText.call(this, text, ...args)
    }
  })
  await colleague.goto(`/pages/${id}`)
  await expect(colleague.getByRole('button', { name: 'Add sticky note' })).toBeEnabled()
  await page.goto(`/pages/${id}`)
  await page.getByRole('button', { name: 'Add sticky note' }).click()
  const canvas = page.locator('canvas.interactive')
  const bounds = (await canvas.boundingBox())!
  const center = { x: bounds.width / 2, y: bounds.height / 2 }
  await canvas.dblclick({ position: center })
  const textEditor = page.locator('textarea.excalidraw-wysiwyg')
  await textEditor.fill('Shorter demos')
  await textEditor.press('Escape')
  await expect(colleague.locator('html')).toHaveAttribute('data-sticky-note-seen', 'true')

  type NoteElement = { id: string; type: string; x: number; containerId?: string; text?: string }
  const noteElements = async (): Promise<NoteElement[]> => {
    const board = await (await page.request.get(`/api/pages/${id}`)).json()
    const scene = board.content.content[0].attrs.scene
    return scene ? JSON.parse(scene).elements : []
  }
  const [note, label] = await noteElements()
  expect(note).toMatchObject({ type: 'rectangle', fillStyle: 'solid', opacity: 100 })
  expect(label).toMatchObject({ containerId: note.id, type: 'text', text: 'Shorter demos', strokeColor: '#000000' })
  await canvas.click({ position: center })
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await noteElements()).map(({ x }) => x)).toEqual([note.x + 1, label.x + 1])
  await page.keyboard.press('Control+d')
  await expect.poll(async () => (await noteElements()).length).toBe(4)
  await page.keyboard.press('Delete')
  await expect.poll(async () => (await noteElements()).map(({ id }) => id)).toEqual([note.id, label.id])

  await colleague.reload()
  await expect(colleague.locator('html')).toHaveAttribute('data-sticky-note-seen', 'true')
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Add sticky note' })).toHaveCount(0)
  await colleague.context().close()
  await ctx.close()
})

test('a private note round reveals saved drafts to the shared canvas', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const owner = await ctx.newPage()
  const board = await owner.request.post('/api/pages', {
    headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Private retro', kind: 'whiteboard' },
  })
  expect(board.status()).toBe(201)
  const path = `/pages/${(await board.json()).id}`
  const [ana, ben] = await Promise.all(['ana', 'ben'].map((name) => login(browser, { email: `${name}-board@e2e.test`, password: 'whiteboard-pass-123' })))
  const inputs = ['Shorter sync', 'Clear handoff']
  for (const p of [owner, ana, ben]) {
    await p.setViewportSize({ width: 1600, height: 950 })
    await p.addInitScript((labels) => {
      const fill = CanvasRenderingContext2D.prototype.fillText
      const seen = new Set<string>()
      CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
        if (labels.includes(text)) {
          seen.add(text)
          document.documentElement.dataset.revealedNotes = String(seen.size)
        }
        return fill.call(this, text, ...args)
      }
    }, inputs)
  }
  await Promise.all([owner, ana, ben].map((p) => p.goto(path)))
  await Promise.all([owner, ana, ben].map((p) => expect(p.getByRole('button', { name: 'Add sticky note', exact: true })).toBeEnabled()))
  const workshop = owner.locator('summary').filter({ hasText: 'Workshop' })
  await workshop.click()
  await expect(owner.getByLabel('Reveal mode')).toHaveValue('anonymous')
  await owner.getByRole('button', { name: 'Start private round' }).click()
  const addPrivateNote = (p: Page) => p.getByRole('button', { name: 'Add private sticky note' })
  const lock = (p: Page) => p.getByRole('img', { name: 'Private sticky note', exact: true })
  const myNotes = async (p: Page) => (await (await p.request.get(`/api${path}/private-notes`)).json()).notes
  const dragNote = async (p: Page, x: number, y: number, dx: number, dy: number) => {
    await p.mouse.move(x, y)
    await p.mouse.down()
    await p.mouse.move(x + dx, y + dy, { steps: 4 })
    await p.mouse.up()
  }
  const write = async (p: Page, text: string) => {
    await expect(p.getByText('Anonymous round', { exact: true })).toBeVisible()
    const menu = p.locator('summary').filter({ hasText: 'Workshop' })
    await menu.click()
    await expect(p.getByText('Position and style remain visible.', { exact: false })).toBeVisible()
    await menu.click()
    await addPrivateNote(p).click()
    await expect(lock(p)).toBeVisible()
    await p.getByTestId('color-top-pick-#a5d8ff').click()
    const bounds = await p.locator('.whiteboard-canvas').boundingBox()
    if (!bounds) throw new Error('Whiteboard missing')
    await p.mouse.dblclick(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    const field = p.locator('.excalidraw-wysiwyg')
    await expect(field).toBeFocused()
    await field.fill(text)
    await field.press('Escape')
    await expect.poll(() => myNotes(p)).toMatchObject([{ text, appearance: { shape: { backgroundColor: '#a5d8ff' } } }])
    return bounds
  }
  const [canvas] = await Promise.all([write(ana, inputs[0]), write(ben, inputs[1])])
  expect(await myNotes(owner)).toEqual([])
  await expect(lock(owner)).toHaveCount(0)
  await expect(owner.getByText(inputs[0], { exact: true })).toHaveCount(0)
  await expect(ana.getByText(inputs[1], { exact: true })).toHaveCount(0)
  expect((await (await owner.request.get(`/api${path}`)).json()).content.content[0].attrs?.scene).toBeUndefined()
  await expect(owner.locator('html')).not.toHaveAttribute('data-revealed-notes')
  const [placed] = await myNotes(ana)
  expect(placed.x + 90).toBeCloseTo((canvas.width - 2) / 2, 0)
  expect(placed.y + 60).toBeCloseTo((canvas.height - 2) / 2, 0)
  const left = canvas.x + 1 + placed.x
  const top = canvas.y + 1 + placed.y
  await dragNote(ana, left + 30, top + 26, 50, 35)
  await expect.poll(async () => (await myNotes(ana))[0]).toMatchObject({ x: placed.x + 50, y: placed.y + 35 })
  // Excalidraw positions the center of the southeast handle just outside the shape.
  await ana.mouse.click(left + 50 + 30, top + 35 + 26)
  await dragNote(ana, left + 50 + 180 + 4, top + 35 + 120 + 4, 45, 25)
  await expect.poll(async () => (await myNotes(ana))[0].appearance.shape.width).toBeGreaterThan(180)
  const [moved] = await myNotes(ana)
  const [placedByBen] = await myNotes(ben)
  await ana.reload()
  await expect(lock(ana)).toBeVisible()
  expect(await myNotes(ana)).toEqual([moved])

  await ben.context().setOffline(true)
  const reveal = owner.getByRole('button', { name: 'Reveal all notes' })
  if (!(await reveal.isVisible())) await workshop.click()
  await reveal.click()
  await expect(owner.getByRole('button', { name: 'Go to revealed notes' })).toBeVisible()
  const content = (await (await owner.request.get(`/api${path}`)).json()).content
  const { elements } = JSON.parse(content.content[0].attrs.scene)
  for (const { text, x, y, appearance } of [moved, placedByBen]) {
    const label = elements.find((element: { originalText?: string }) => element.originalText === text)
    expect(elements.find((element: { id: string }) => element.id === label.containerId)).toMatchObject({ x, y, width: appearance.shape.width, height: appearance.shape.height, backgroundColor: '#a5d8ff' })
  }
  for (const p of [owner, ana]) {
    await p.getByRole('button', { name: 'Go to revealed notes' }).click()
    await expect(p.locator('html')).toHaveAttribute('data-revealed-notes', '2')
    await expect(addPrivateNote(p)).toHaveCount(0)
  }
  await ben.context().setOffline(false)
  await ben.reload()
  await ben.getByRole('button', { name: 'Go to revealed notes' }).click()
  await expect(ben.locator('html')).toHaveAttribute('data-revealed-notes', '2')
  await Promise.all([ctx.close(), ana.context().close(), ben.context().close()])
})

test('private draft stays out of shared canvas, PNG, clipboard and exports in Chromium and Firefox', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, permissions: ['clipboard-read', 'clipboard-write'] })
  const ff = await firefox.launch()
  try {
    const author = await ctx.newPage()
    const observer = await login(ff, { email: 'ana-board@e2e.test', password: 'whiteboard-pass-123' })
    const created = await author.request.post('/api/pages', {
      headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Private draft isolation', kind: 'whiteboard' },
    })
    expect(created.status()).toBe(201)
    const path = `/pages/${(await created.json()).id}`
    const secret = 'DRAFTONLY'
    const publicText = 'New sticky note'
    for (const page of [author, observer]) {
      await page.addInitScript(({ secret, publicText }) => {
        const drawn = new WeakMap<HTMLCanvasElement, Set<string>>()
        const record = (canvas: HTMLCanvasElement, text: string) => {
          if (!drawn.has(canvas)) drawn.set(canvas, new Set())
          drawn.get(canvas)!.add(text)
          if (canvas.isConnected) document.documentElement.dataset[text === secret ? 'privateDrawn' : 'publicDrawn'] = 'yes'
        }
        const fillText = CanvasRenderingContext2D.prototype.fillText
        CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
          if (text === secret || text === publicText) record(this.canvas, text)
          return fillText.call(this, text, ...args)
        }
        // Excalidraw caches element rendering on offscreen canvases before compositing.
        const drawImage = CanvasRenderingContext2D.prototype.drawImage
        CanvasRenderingContext2D.prototype.drawImage = function (...args: Parameters<typeof drawImage>) {
          if (args[0] instanceof HTMLCanvasElement) {
            for (const label of drawn.get(args[0]) ?? []) record(this.canvas, label)
          }
          return Reflect.apply(drawImage, this, args)
        }
        const toBlob = HTMLCanvasElement.prototype.toBlob
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          const labels = drawn.get(this)
          if (labels?.has(secret)) document.documentElement.dataset.privatePreview = 'yes'
          if (labels?.has(publicText)) document.documentElement.dataset.publicPreview = 'yes'
          return toBlob.apply(this, args)
        }
      }, { secret, publicText })
    }

    const wire = new Set<string>()
    observer.on('websocket', (socket) => {
      if (!socket.url().endsWith('/collab')) return
      socket.on('framereceived', ({ payload }) => {
        const message = payload.toString()
        for (const label of [secret, publicText]) if (message.includes(label)) wire.add(label)
      })
    })
    await observer.goto(path)
    const done = observer.getByRole('button', { name: 'Done editing', exact: true })
    const edit = observer.getByRole('button', { name: 'Edit', exact: true })
    await expect(done.or(edit)).toBeVisible()
    if (await done.isVisible()) await done.click()
    await expect(edit).toBeVisible()

    await author.goto(path)
    const workshop = author.locator('summary').filter({ hasText: 'Workshop' })
    await workshop.click()
    await author.getByRole('button', { name: 'Start private round' }).click()
    await author.getByRole('button', { name: 'Add private sticky note' }).click()
    const bounds = (await author.locator('.whiteboard-canvas').boundingBox())!
    const [x, y] = [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2]
    await author.mouse.dblclick(x, y)
    const input = author.locator('.excalidraw-wysiwyg')
    await expect(input).toBeFocused()
    await input.fill(secret)
    await author.evaluate(() => navigator.clipboard.writeText('clipboard sentinel'))
    await input.press('Control+a')
    await input.press('Control+c')
    expect(await author.evaluate(() => navigator.clipboard.readText())).toBe('clipboard sentinel')
    await input.press('Escape')
    const myNotes = async () => (await (await author.request.get(`/api${path}/private-notes`)).json()).notes
    await expect.poll(myNotes).toMatchObject([{ text: secret }])
    await expect(author.locator('html')).toHaveAttribute('data-private-drawn', 'yes')

    await author.mouse.click(x - 50, y - 30)
    for (const [shortcut, type] of [['Control+c', 'copy'], ['Control+x', 'cut']]) {
      await author.keyboard.press(shortcut)
      const allowed = await author.evaluate((type) => document.dispatchEvent(new ClipboardEvent(type, { bubbles: true, cancelable: true })), type)
      expect(allowed).toBe(false)
      expect(await author.evaluate(() => navigator.clipboard.readText())).toBe('clipboard sentinel')
      await expect(author.getByRole('img', { name: 'Private sticky note', exact: true })).toBeVisible()
    }
    expect(await myNotes()).toMatchObject([{ text: secret }])

    // The observer is in reading mode, so the author must produce the new PNG while the
    // draft is on their canvas.
    await author.getByRole('button', { name: 'Add sticky note', exact: true }).click()
    await expect(author.locator('html')).toHaveAttribute('data-public-preview', 'yes')
    await expect(author.locator('html')).not.toHaveAttribute('data-private-preview')
    const attrs = async () => (await (await author.request.get(`/api${path}`)).json()).content.content[0].attrs
    await expect.poll(async () => (await attrs()).preview).toMatch(/^data:image\/png;base64,/)
    const { scene, preview } = await attrs()
    expect(JSON.parse(scene).elements).toHaveLength(2)
    expect(scene).toContain(publicText)
    expect(scene).not.toContain(secret)

    await expect(observer.locator('html')).toHaveAttribute('data-public-drawn', 'yes')
    expect(wire.has(publicText)).toBe(true)
    expect(wire.has(secret)).toBe(false)
    await expect(observer.locator('html')).not.toHaveAttribute('data-private-drawn')
    await expect(observer.getByRole('img', { name: 'Private sticky note', exact: true })).toHaveCount(0)
    const round = await observer.request.get(`/api${path}/private-notes`)
    expect(round.ok()).toBe(true)
    expect((await round.json()).notes).toEqual([])
    for (const format of ['json', 'html']) {
      const response = await author.request.get(`/api${path}/export?format=${format}`)
      expect(response.ok()).toBe(true)
      const exported = await response.text()
      expect(exported).not.toContain(secret)
      expect(exported).toContain(preview)
      if (format === 'json') expect(exported).toContain(publicText)
    }
  } finally {
    await ff.close()
    await ctx.close()
  }
})

test('a solo facilitator can reveal a new sticky while it is still saving', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const board = await page.request.post('/api/pages', {
    headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Solo retro', kind: 'whiteboard' },
  })
  expect(board.status()).toBe(201)
  const path = `/pages/${(await board.json()).id}`
  await page.goto(path)
  const workshop = page.locator('summary').filter({ hasText: 'Workshop' })
  await workshop.click()
  await page.getByLabel('Reveal mode').selectOption('named')
  await page.getByRole('button', { name: 'Start private round' }).click()

  let releaseSave!: () => void
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
  let saved = false
  await page.route(`**/api${path}/private-notes`, async (route) => {
    const action = route.request().method() === 'POST' ? route.request().postDataJSON().action : null
    if (action === 'save') {
      await saveGate
      const response = await route.fetch()
      saved = response.ok()
      await route.fulfill({ response })
    } else if (action === 'reveal' && !saved) {
      await route.abort()
    } else await route.continue()
  })
  try {
    await page.getByRole('button', { name: 'Add private sticky note' }).click()
    const reveal = page.getByRole('button', { name: 'Reveal all notes' })
    await workshop.click()
    await reveal.click()
    await expect(reveal).toBeDisabled()
    releaseSave()
    await expect(page.getByRole('button', { name: 'Go to revealed notes' })).toBeVisible()
    const { content } = await (await page.request.get(`/api${path}`)).json()
    const scene = JSON.parse(content.content[0].attrs.scene)
    expect(scene.elements.filter((e: { type: string }) => e.type === 'rectangle')).toMatchObject([{ customData: { wikiStickyAuthor: OWNER.name } }])
    expect(scene.elements.find((e: { type: string }) => e.type === 'text').originalText).toBe('New sticky note')
    await expect(page.getByRole('img', { name: 'Private sticky note', exact: true })).toHaveCount(0)
    const badge = page.locator('.whiteboard-sticky-author')
    await expect(badge).toHaveText(OWNER.name)
    await page.reload()
    await expect(badge).toHaveText(OWNER.name)
  } finally {
    releaseSave()
    await ctx.close()
  }
})

test('the whiteboard timer follows the workshop across sessions and reconnects', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const owner = await ctx.newPage()
  const create = (path: string, data: object) => owner.request.post(`/api${path}`, { headers: { 'x-wikicraft': '1' }, data })
  expect((await create('/spaces', { key: 'WORKSHOP', name: 'Workshop', defaultRole: 'viewer' })).status()).toBe(201)
  const board = await create('/pages', { spaceKey: 'WORKSHOP', title: 'Timed retro', kind: 'whiteboard' })
  expect(board.status()).toBe(201)
  const path = `/pages/${(await board.json()).id}`
  const ana = await login(browser, { email: 'ana-board@e2e.test', password: 'whiteboard-pass-123' })
  const ben = await login(browser, { email: 'ben-board@e2e.test', password: 'whiteboard-pass-123' })
  await Promise.all([owner.goto(path), ana.goto(path)])
  await expect(ana.getByRole('region', { name: 'Whiteboard' })).toBeVisible()
  const workshop = owner.getByText('Workshop', { exact: true }).and(owner.locator('summary'))
  const panel = owner.getByRole('group', { name: 'Whiteboard timer' })
  await expect(workshop).toBeVisible()
  await expect(panel).toBeHidden()
  await workshop.press('Enter')
  await expect(panel).toBeVisible()
  await owner.getByRole('spinbutton', { name: 'Duration (minutes)' }).press('Escape')
  await expect(panel).toBeHidden()
  await expect(workshop).toBeFocused()
  await workshop.click()
  await owner.getByRole('spinbutton', { name: 'Duration (minutes)' }).fill('2')
  await owner.getByRole('button', { name: 'Start timer' }).click()
  const remaining = (page: Page) => page.getByRole('timer', { name: 'Time remaining' })
  await expect(panel).toBeHidden()
  await expect(remaining(owner)).toBeVisible()
  await expect(remaining(ana)).toBeVisible()
  await expect(ana.locator('summary').filter({ hasText: 'Workshop' })).toHaveCount(0)
  await expect(ana.getByRole('button', { name: 'Pause timer' })).toHaveCount(0)

  await ben.goto(path)
  await expect(remaining(ben)).toHaveText(/^(?:2:00|1:\d\d)$/)
  await ana.context().setOffline(true)
  await workshop.click()
  await owner.getByRole('button', { name: 'Pause timer' }).click()
  await expect(ben.getByText('Timer paused')).toBeVisible()
  const paused = await remaining(ben).innerText()
  await owner.getByRole('button', { name: 'Add 1 minute' }).click()
  const [min, sec] = paused.split(':')
  const extended = `${Number(min) + 1}:${sec}`
  await expect(remaining(ben)).toHaveText(extended)
  await ana.context().setOffline(false)
  await expect(ana.getByText('Timer paused')).toBeVisible()
  await expect(remaining(ana)).toHaveText(extended)

  await owner.getByRole('button', { name: 'Resume timer' }).click()
  await expect(ana.getByText('Timer paused')).toHaveCount(0)
  await owner.getByRole('button', { name: 'Reset timer' }).click()
  await expect(remaining(ben)).toHaveCount(0)
  await Promise.all([ctx.close(), ana.context().close(), ben.context().close()])
})

test('pages and whiteboards follow the workspace opening mode and profile override', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/admin')
  const workspaceMode = page.getByLabel('Default page mode')
  await expect(workspaceMode).toHaveValue('edit')
  await workspaceMode.selectOption('read')
  await expect(workspaceMode).toHaveValue('read')
  await page.goto(pageUrl)
  await expect(page.locator('.page-title')).not.toBeEditable()
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')

  const board = await page.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Board opening mode', kind: 'whiteboard' } })
  expect(board.status()).toBe(201)
  const boardUrl = `/pages/${(await board.json()).id}`
  await page.goto(boardUrl)
  const editBoard = page.getByRole('button', { name: 'Edit', exact: true })
  await expect(editBoard).toBeVisible()
  await expect(page.locator('.whiteboard-canvas canvas').first()).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Whiteboard title' })).not.toBeEditable()
  await editBoard.click()
  await expect(page.getByTestId('toolbar-rectangle')).toBeAttached()
  await drawBoardShape(page, 'rectangle', 260, 180)
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  await expect(editBoard).toBeVisible()
  const boardCanvas = page.locator('.whiteboard-canvas canvas.static')
  const rendered = () => boardCanvas.evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL())
  const bounds = (await boardCanvas.boundingBox())!
  await page.mouse.move(bounds.x + 290, bounds.y + 210)
  const beforePan = await rendered()
  await page.mouse.wheel(0, 60)
  await expect.poll(async () => (await rendered()) !== beforePan).toBe(true)
  const beforeZoom = await rendered()
  await page.keyboard.down('Control')
  await page.mouse.wheel(0, -50)
  await page.keyboard.up('Control')
  await expect.poll(async () => (await rendered()) !== beforeZoom).toBe(true)

  await page.goto('/settings')
  const profileMode = page.getByLabel('Open pages in')
  await expect(profileMode).toHaveValue('')
  await profileMode.selectOption('edit')
  await expect(profileMode).toHaveValue('edit')
  await page.goto(boardUrl)
  await expect(page.getByTestId('toolbar-rectangle')).toBeAttached()
  await page.goto(pageUrl)
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')

  // back to the defaults: the rest of the journey edits right away
  await page.goto('/settings')
  await profileMode.selectOption('')
  await expect(profileMode).toHaveValue('')
  await page.goto('/admin')
  await workspaceMode.selectOption('edit')
  await expect(workspaceMode).toHaveValue('edit')
  await page.goto(pageUrl)
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
  await ctx.close()
})

test('a link to a block opens the page at that block', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  // every stored block has an id, the callout too
  const callout = await page.evaluate(async (id) => {
    const p = await (await fetch(`/api/pages/${id}`)).json()
    const find = (n: { type: string; attrs?: Record<string, unknown>; content?: unknown[] }): string | null =>
      n.type === 'callout' ? (n.attrs?.blockId as string) : (n.content ?? []).map((c) => find(c as never)).find(Boolean) ?? null
    return find(p.content)
  }, pageId)
  expect(callout).toMatch(/^[a-z][a-z0-9]{7}$/)
  // the drag handle's link button copies the block's link; the handle follows mouse movement,
  // so move again until the editor has placed it (slow CI machines miss a single hover)
  const handle = page.locator('.drag-handle .block-link')
  await expect(async () => {
    await page.mouse.move(0, 0)
    await editor.getByText('Dates are estimates.').hover()
    await expect(handle).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  await handle.click()
  await expect(page.locator('.toast')).toHaveText('Link to this block copied')
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toMatch(new RegExp(`/pages/${pageId}#block-[a-z0-9]{8}$`))
  // opening it scrolls to the block and highlights it
  const other = await ctx.newPage()
  await other.goto(`${pageUrl}#block-${callout}`)
  await expect(other.locator('.ProseMirror .block-flash')).toContainText('Dates are estimates.', { timeout: 20_000 })
  await ctx.close()
})

test('the menu of a block turns it into something else, copies and deletes it', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const markdown = 'First words\n\n- one\n- two\n- three\n\n> [!NOTE]\n> Inside a panel\n\n| a | b |\n|---|---|\n| c | d |\n\n- A\n  - B\n  - C\n  - D\n- E\n\n  more\n\n> [!NOTE]\n> - In a list\n\nArea $x^2$\n\nLast words'
  const created = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Block menu', markdown } })
  expect(created.status()).toBe(201)
  await page.goto(`/pages/${(await created.json()).id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  const menu = page.getByRole('menu', { name: 'Block menu' })
  const choose = async (text: string | RegExp, item: string) => {
    await expect(async () => {
      await page.mouse.move(0, 0)
      await editor.getByText(text, { exact: true }).first().hover()
      await page.getByRole('button', { name: 'Block menu' }).click({ timeout: 1_000 })
      await expect(menu).toBeVisible({ timeout: 1_000 })
    }).toPass({ timeout: 15_000 })
    // the handle is beside the text, not over it
    const [grip, block] = [await page.locator('.drag-handle').boundingBox(), await editor.getByText(text, { exact: true }).first().boundingBox()]
    expect(grip!.x + grip!.width).toBeLessThanOrEqual(block!.x + 1)
    await menu.getByRole('menuitem', { name: item }).click()
    await expect(menu).toHaveCount(0)
  }

  await choose('First words', 'Heading 2')
  await expect(editor.locator('h2')).toHaveText('First words')
  await choose('First words', 'Task list')
  await expect(editor.locator('h2')).toHaveCount(0)
  await expect(editor.locator('ul[data-type="taskList"] li')).toContainText('First words')
  // one item leaves its list, the others stay
  await choose('two', 'Quote')
  await expect(editor.locator('blockquote')).toHaveText('two')
  await expect(editor.locator('ul:not([data-type]) li').filter({ hasText: /^(one|two|three)$/ })).toHaveText(['one', 'three'])
  // text in a panel stays in it
  await choose('Inside a panel', 'Heading 3')
  await expect(editor.locator('.callout h3')).toHaveText('Inside a panel')

  // of nested items too only the one: it leaves all its lists, the others stay what they are
  const kinds = () => editor.evaluate((e) => [...e.querySelectorAll('li, h1, h2, h3, pre')].map((n) => {
    const own = n.tagName === 'LI' ? n.querySelector('p')!.textContent : n.textContent
    const list = n.parentElement!.closest('ul, ol')
    return `${own} ${n.tagName === 'LI' ? (list!.getAttribute('data-type') ?? list!.tagName.toLowerCase()) : n.tagName.toLowerCase()}`
  }).filter((k) => /^(A|B|C|D|E|more) /.test(k)))
  await choose('C', 'Heading 3')
  expect(await kinds()).toEqual(['A ul', 'B ul', 'C h3', 'D ul', 'E ul'])
  await choose('B', 'Numbered list')
  expect(await kinds()).toEqual(['A ul', 'B ol', 'C h3', 'D ul', 'E ul'])
  // a second paragraph of an item
  await page.waitForTimeout(600) // undo takes back what was done within half a second together
  await choose('more', 'Task list')
  expect(await kinds()).toEqual(['A ul', 'B ol', 'C h3', 'D ul', 'E ul', 'more taskList'])
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(kinds).toEqual(['A ul', 'B ol', 'C h3', 'D ul', 'E ul'])
  // the only text of a panel: the panel stays
  await page.waitForTimeout(600)
  await choose('Inside a panel', 'Delete')
  await expect(editor.locator('.callout')).toHaveCount(2)
  await expect(editor.locator('.callout').first()).not.toContainText('Inside a panel')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(editor.locator('.callout').first()).toContainText('Inside a panel')

  await page.waitForTimeout(600)
  await choose('In a list', 'Delete')
  await expect(editor.locator('.callout')).toHaveCount(2)
  // at its top edge the handle is for the panel itself
  await page.mouse.move(0, 0)
  await editor.locator('.callout').first().hover({ position: { x: 60, y: 3 } })
  await page.locator('.drag-grip').click()
  await menu.getByRole('menuitem', { name: 'Delete' }).click()
  await expect(editor.locator('.callout')).toHaveCount(1)
  // what has no letters of its own is code too
  await choose(/^Area/, 'Code block')
  await expect(editor.locator('pre')).toContainText('Area x^2')

  await choose('Last words', 'Duplicate')
  await expect(editor.getByText('Last words', { exact: true })).toHaveCount(2)
  const ids = await editor.locator('p', { hasText: 'Last words' }).evaluateAll((ps) => ps.map((p) => p.getAttribute('data-blockid')))
  expect(new Set(ids).size).toBe(2)
  await choose('Last words', 'Delete')
  await expect(editor.getByText('Last words', { exact: true })).toHaveCount(1)
  // the last item takes its list along
  await choose('one', 'Delete')
  await choose('three', 'Delete')
  await expect(editor.locator('ul:not([data-type]) li').filter({ hasText: /^(one|two|three)$/ })).toHaveCount(0)
  await expect(editor.locator('ul:not([data-type])').first()).toContainText('A')
  // Escape closes it and changes nothing
  const before = await editor.innerText()
  await editor.getByText('Last words').hover()
  await page.getByRole('button', { name: 'Block menu' }).click()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  expect(await editor.innerText()).toBe(before)
  await ctx.close()
})

test('a page can be read before its live connection is there', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const rows = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the text`).join('\n\n')
  const created = await ctx.request.post('/api/pages', {
    headers: { 'x-wikicraft': '1' },
    data: { spaceKey: 'PRODUCT', title: 'Slow connection', markdown: `Start\n\n[Roadmap](${pageUrl})\n\n${rows}\n\n## Far down\n\nThe end` },
  })
  expect(created.status()).toBe(201)
  const { id } = await created.json()
  // the connection only opens when the test says so
  let connect = () => {}
  let gate = Promise.resolve()
  const hold = () => { gate = new Promise((resolve) => { connect = resolve }) }
  await page.routeWebSocket(/\/collab$/, async (ws) => {
    await gate
    ws.connectToServer()
  })
  const text = page.locator('.ProseMirror')
  const scrolled = () => page.evaluate(() => Math.max(...[...document.querySelectorAll('*')].map((e) => (e.closest('.sidebar') ? 0 : e.scrollTop))))

  hold()
  await page.goto(`/pages/${id}`)
  await expect(text).toContainText('Line 60 of the text')
  await expect(text).toHaveAttribute('contenteditable', 'false')
  await expect(page.locator('.editor-toolbar-waiting')).toHaveText('Connecting…')
  // the live document takes over where the reader is, with the text once
  await text.getByText('Line 40 of the text').scrollIntoViewIfNeeded()
  const before = await scrolled()
  expect(before).toBeGreaterThan(100)
  const top = (await text.getByText('Line 40 of the text').boundingBox())!.y
  connect()
  await expect(text).toHaveAttribute('contenteditable', 'true')
  await expect(page.locator('.editor-toolbar-waiting')).toHaveCount(0)
  await expect(text.getByText('Line 40 of the text')).toHaveCount(1)
  expect(Math.abs((await text.getByText('Line 40 of the text').boundingBox())!.y - top)).toBeLessThan(5)
  await text.getByText('Start', { exact: true }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' typed live')
  await expect(text).toContainText('Start typed live')

  // away and back, again without a connection: what was typed is there, and links work
  await page.locator('.tree-row', { hasText: 'Roadmap 2027' }).click()
  await expect(text).toContainText('ship the mobile app')
  hold()
  await page.locator('.tree-row', { hasText: 'Slow connection' }).click()
  await expect(text).toContainText('Start typed live')
  await expect(text).toHaveAttribute('contenteditable', 'false')
  await text.getByRole('link', { name: 'Roadmap' }).click()
  await expect(text).toContainText('ship the mobile app')
  connect()

  // an anchor in the address works too
  hold()
  await page.goto('/spaces')
  await page.goto(`/pages/${id}#far-down`)
  await expect(text.getByRole('heading', { name: 'Far down' })).toBeInViewport()
  await expect(text).toHaveAttribute('contenteditable', 'false')
  connect()
  await ctx.request.delete(`/api/pages/${id}`, { headers: { 'x-wikicraft': '1' } })
  await ctx.close()
})

test('two people edit the same page live', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ storageState: ownerState })
  const owner = await ownerCtx.newPage()
  await owner.goto('/admin/users')
  await owner.evaluate(async (m) => {
    await fetch('/api/users', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ ...m, role: 'member' }) })
  }, MEMBER)
  const member = await login(browser, MEMBER)
  await owner.goto(pageUrl)
  await member.goto(pageUrl)
  const ownerEditor = owner.locator('.ProseMirror[contenteditable="true"]')
  const memberEditor = member.locator('.ProseMirror[contenteditable="true"]')
  await expect(ownerEditor).toBeVisible({ timeout: 20_000 })
  await expect(memberEditor).toBeVisible({ timeout: 20_000 })
  await ownerEditor.locator('p').first().click()
  await owner.keyboard.press('End')
  await owner.keyboard.type(' Owner was here.')
  await expect(memberEditor).toContainText('Owner was here.', { timeout: 15_000 })
  await memberEditor.locator('p').first().click()
  await member.keyboard.press('End')
  await member.keyboard.type(' Max too.')
  await expect(ownerEditor).toContainText('Max too.', { timeout: 15_000 })
  await ownerCtx.close()
  await member.context().close()
})

test('Chromium and Firefox edit one paragraph at once, and offline edits merge', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ storageState: ownerState })
  const owner = await ownerCtx.newPage()
  await owner.goto('/')
  const id = await owner.evaluate(async (who) => {
    const json = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    await fetch('/api/users', { method: 'POST', headers: json, body: JSON.stringify({ ...who, role: 'member' }) })
    const r = await fetch('/api/pages', { method: 'POST', headers: json, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Standup', markdown: 'Agenda:\n\nNotes:' }) })
    return (await r.json()).id as string
  }, FIONA)
  const ff = await firefox.launch()
  const fiona = await login(ff, FIONA)
  // Fiona's connection for live editing goes through the test, which can cut it
  let offline = false
  const sockets: { close: () => Promise<void> }[] = []
  await fiona.routeWebSocket(/\/collab$/, (ws) => {
    if (offline) return void ws.close()
    ws.connectToServer()
    sockets.push(ws)
  })
  await owner.goto(`/pages/${id}`)
  await fiona.goto(`/pages/${id}`)
  const a = owner.locator('.ProseMirror[contenteditable="true"]')
  const b = fiona.locator('.ProseMirror[contenteditable="true"]')
  await expect(a).toBeVisible({ timeout: 20_000 })
  await expect(b).toBeVisible({ timeout: 20_000 })
  // the document's text, without the other person's caret and name label
  const text = (e: typeof a) =>
    e.evaluate((el) => {
      const copy = el.cloneNode(true) as HTMLElement
      copy.querySelectorAll('[class*="collaboration-carets"]').forEach((c) => c.remove())
      return (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
    })
  const same = () => expect.poll(async () => (await text(a)) === (await text(b)), { timeout: 15_000 }).toBe(true)

  // both type in the same paragraph at the same time, one at its start, one at its end
  await a.getByText('Agenda:').click()
  await owner.keyboard.press('Home')
  await b.getByText('Agenda:').click()
  await fiona.keyboard.press('End')
  await Promise.all([owner.keyboard.type('Daily ', { delay: 25 }), fiona.keyboard.type(' beta two', { delay: 25 })])
  await same()
  expect(await text(a)).toContain('Daily Agenda: beta two')
  // at the very same spot the letters may interleave, but none is lost and both see the same
  await Promise.all([owner.keyboard.press('End'), fiona.keyboard.press('End')])
  await Promise.all([owner.keyboard.type(' xyz', { delay: 25 }), fiona.keyboard.type(' qrs', { delay: 25 })])
  await same()
  const tail = (await text(a)).split('beta two')[1].split('Notes:')[0]
  expect([...tail.replace(/\s/g, '')].sort().join('')).toBe('qrsxyz')

  // Fiona loses the connection and keeps writing; the owner writes too; both arrive
  offline = true
  await Promise.all(sockets.splice(0).map((s) => s.close()))
  await b.getByText('Notes:').click()
  await fiona.keyboard.press('End')
  await fiona.keyboard.type(' written offline')
  await a.getByText('Notes:').click()
  await owner.keyboard.press('Home')
  await owner.keyboard.type('Owner: ')
  await expect.poll(() => text(a)).toContain('Owner: Notes:')
  expect(await text(a)).not.toContain('written offline')
  offline = false
  await expect.poll(() => text(a), { timeout: 30_000 }).toContain('Notes: written offline')
  await expect.poll(() => text(b), { timeout: 30_000 }).toContain('Owner: Notes:')
  await same()
  // and the server kept the merged page
  await expect
    .poll(async () => owner.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 20_000 })
    .toMatch(/Owner: .*Notes:.*written offline/)
  await fiona.context().close()
  await ff.close()
  await ownerCtx.close()
})

test('Firefox closes the live connection of a page when another one is opened', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const ids: string[] = []
  for (const title of ['Morning notes', 'Evening notes']) {
    const created = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, markdown: `${title} text` } })
    expect(created.status()).toBe(201)
    ids.push((await created.json()).id)
  }
  const ff = await firefox.launch()
  const fiona = await login(ff, FIONA)
  const open = new Set<string>()
  let n = 0
  fiona.on('websocket', (ws) => {
    const page = /\/pages\/([^/]+)\/collab$/.exec(new URL(ws.url()).pathname)?.[1]
    if (!page) return
    const name = `${page} ${++n}`
    open.add(name)
    ws.on('close', () => open.delete(name))
  })
  const connected = () => [...open].map((name) => name.split(' ')[0])
  await fiona.goto(`/pages/${ids[0]}`)
  await expect(fiona.locator('.ProseMirror')).toContainText('Morning notes text', { timeout: 20_000 })
  await expect.poll(connected).toEqual([ids[0]])
  await fiona.locator('.tree-row', { hasText: 'Evening notes' }).click()
  await expect(fiona.locator('.ProseMirror')).toContainText('Evening notes text')
  await expect.poll(connected).toEqual([ids[1]])
  await ff.close()
  await ctx.close()
})

test('comments and search', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  await page.getByTitle('Comments').click()
  await page.locator('.side-panel textarea').first().fill('Can we pull the mobile app into Q2?')
  await page.locator('.side-panel .btn-primary').first().click()
  await expect(page.locator('.side-panel')).toContainText('pull the mobile app into Q2')
  // an image in a comment: picked with the image button, shown in the thread
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  await page.locator('.side-panel input[type=file]').last().setInputFiles({ name: 'sketch.png', mimeType: 'image/png', buffer: png })
  const box = page.locator('.side-panel textarea').last()
  await expect(box).toHaveValue(/!\[sketch\]\(\/api\/attachments\/[0-9a-f-]+\/content\)/)
  await page.locator('.side-panel .btn-primary').last().click()
  const img = page.locator('.side-panel .comment-image img')
  await expect(img).toHaveAttribute('alt', 'sketch')
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(1)
  // an image added while a comment is still on its way stays in the box
  let release = () => {}
  const held = new Promise<void>((done) => { release = done })
  await page.route('**/api/pages/*/comments', async (route) => {
    if (route.request().method() === 'POST') await held
    await route.continue()
  })
  await box.fill('One more thing')
  await page.locator('.side-panel .btn-primary').last().click()
  await page.locator('.side-panel input[type=file]').last().setInputFiles({ name: 'later.png', mimeType: 'image/png', buffer: png })
  await expect(box).toHaveValue(/One more thing\s+!\[later\]/)
  release()
  await expect(page.locator('.side-panel')).toContainText('One more thing')
  await expect(box).toHaveValue(/^!\[later\]\(\/api\/attachments\/[0-9a-f-]+\/content\)\s*$/)
  await page.unroute('**/api/pages/*/comments')
  // search (index updates asynchronously)
  await expect
    .poll(async () => page.evaluate(async () => (await (await fetch('/api/search?q=mobile')).json()).length), { timeout: 20_000 })
    .toBeGreaterThan(0)
  await page.keyboard.press('Control+k')
  await page.getByPlaceholder(/Search pages/).fill('mobile')
  await expect(page.locator('.palette').getByText('Roadmap 2027').first()).toBeVisible()
  await ctx.close()
})

test('search names the attached file with the words', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title: 'Contracts', markdown: 'All of them' } })
  const id = (await r.json()).id as string
  await ctx.request.post(`/api/pages/${id}/attachments`, { headers, multipart: { file: { name: 'terms.txt', mimeType: 'text/plain', buffer: Buffer.from('payable in doubloons only') } } })
  await expect.poll(async () => (await (await ctx.request.get('/api/search?q=doubloons')).json()).length, { timeout: 20_000 }).toBe(1)
  await page.goto('/')
  await expect(page.locator('.sidebar')).toBeVisible()
  await page.keyboard.press('Control+k')
  await page.getByPlaceholder(/Search pages/).fill('doubloons')
  await expect(page.locator('.palette')).toContainText('Found in the file terms.txt')
  await expect(page.locator('.palette .r-snippet')).toHaveText('payable in doubloons only')
  await page.goto('/search?q=doubloons')
  await expect(page.getByRole('link', { name: /Found in the file terms\.txt/ })).toHaveAttribute('href', /\/api\/attachments\/.+\/content/)
  await ctx.close()
})

test('a commenter anchors a thread without editing the page', async ({ browser }) => {
  const ownerContext = await browser.newContext({ storageState: ownerState, baseURL: test.info().project.use.baseURL })
  const commenterAccount = { name: 'Casey Commenter', email: 'casey@e2e.test', password: 'comment-test-123' }
  const headers = { 'X-Wikicraft': '1' }
  const original = 'Read the selected phrase in its original paragraph.'
  const phrase = 'selected phrase'
  const request = ownerContext.request
  expect((await request.post('/api/users', { headers, data: { ...commenterAccount, role: 'member' } })).status()).toBe(201)
  expect((await request.post('/api/spaces', { headers, data: { key: 'INLINE', name: 'Inline comments', defaultRole: 'commenter' } })).status()).toBe(201)
  const response = await request.post('/api/pages', { headers, data: { spaceKey: 'INLINE', title: 'A page to discuss', markdown: original } })
  expect(response.status()).toBe(201)
  const { id } = await response.json()
  const path = `/pages/${id}`
  const page = await login(browser, commenterAccount)
  const before = await (await page.request.get(`/api${path}`)).json()
  expect(before.access).toMatchObject({ comment: true, edit: false })
  await page.goto(path)
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false')
  const paragraph = page.locator('.ProseMirror p').filter({ hasText: original })
  const [start, end] = await paragraph.evaluate((element, text) => {
    const node = element.firstChild!
    const from = node.textContent!.indexOf(text)
    return [from, from + text.length].map((offset) => {
      const range = document.createRange()
      range.setStart(node, offset)
      range.collapse(true)
      const rect = range.getBoundingClientRect()
      return { x: rect.x, y: rect.y + rect.height / 2 }
    })
  }, phrase)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 8 })
  await page.mouse.up()
  await page.getByTitle('Comment', { exact: true }).click()
  const panel = page.locator('.side-panel')
  await expect(panel.locator('.c-quote')).toHaveText(phrase)
  await panel.getByPlaceholder('Add an inline comment…').fill('Can we clarify this?')
  await panel.getByRole('button', { name: 'Comment', exact: true }).click()
  const anchor = page.locator('.ProseMirror [data-inline-comment]')
  await expect(anchor).toHaveText(phrase)
  await page.reload()
  await expect(anchor).toHaveText(phrase)
  await anchor.click()
  const thread = panel.locator('.comment.focused')
  await expect(thread).toContainText('Can we clarify this?')
  await thread.getByRole('button', { name: 'Reply', exact: true }).click()
  await thread.getByPlaceholder('Reply…').fill('Yes, let’s discuss.')
  await thread.getByRole('button', { name: 'Comment', exact: true }).click()
  await expect(thread).toContainText('Yes, let’s discuss.')
  await thread.getByTitle('Resolve', { exact: true }).click()
  await expect(anchor).toHaveClass(/resolved/)
  await panel.getByRole('radio', { name: /^Resolved/ }).click()
  await panel.getByTitle('Reopen', { exact: true }).click()
  await expect(anchor).not.toHaveClass(/resolved/)
  const after = await (await page.request.get(`/api${path}`)).json()
  expect(after.content).toEqual(before.content)
  expect(after.version).toEqual(before.version)

  const owner = await ownerContext.newPage()
  await owner.goto(path)
  await expect(owner.locator('.ProseMirror [data-inline-comment]')).toHaveText(phrase)
  const edit = owner.getByRole('button', { name: 'Edit', exact: true })
  if (await edit.isVisible()) await edit.click()
  await owner.locator('.ProseMirror[contenteditable=true] p').click()
  await owner.keyboard.press('Home')
  await owner.keyboard.insertText('Intro sentence. ')
  await expect(page.locator('.ProseMirror')).toContainText('Intro sentence.')
  await expect(anchor).toHaveText(phrase)
  await page.reload()
  await expect(anchor).toHaveText(phrase)

  // REST edits (like task ticks and version restores) rewrite the whole document on the server:
  // the relative anchor is gone, the quote finds the passage again
  const current = await (await request.get(`/api${path}`)).json()
  expect((await request.put(`/api${path}/content`, { headers, data: { content: current.content } })).status()).toBe(200)
  await expect(page.locator('.ProseMirror')).toContainText('Intro sentence.')
  await expect(anchor).toHaveText(phrase)
  await page.reload()
  await expect(anchor).toHaveText(phrase)
  await page.context().close()
  await ownerContext.close()
})

test('the attachments panel stays in view beside wide content', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const r = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title: 'Wide code', markdown: `\`\`\`\n${'wide '.repeat(80)}\n\`\`\`` } })
  const id = (await r.json()).id as string
  await page.goto(`/pages/${id}`)
  await expect(page.locator('.ProseMirror pre')).toBeVisible({ timeout: 20_000 })
  await page.getByTitle('Attachments').click()
  const panel = (await page.locator('.side-panel').boundingBox())!
  expect(panel.x + panel.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await ctx.close()
})

test('a public link shows the page without an account', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  await page.getByRole('button', { name: 'Share' }).click()
  await page.getByRole('button', { name: 'Create public link' }).click()
  const url = await page.locator('.share-link input').first().inputValue()
  await ctx.close()
  const anon = await browser.newContext()
  const p = await anon.newPage()
  await p.goto(url)
  await expect(p.locator('.public-main > h1')).toHaveText('Roadmap 2027')
  await expect(p.locator('.public-article')).toContainText('ship the mobile app')
  await expect(p.getByText('Shared publicly')).toBeVisible()
  await anon.close()
})

test('space export produces a downloadable archive', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, acceptDownloads: true })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT/settings?tab=export')
  await page.getByText('Website (HTML)').click()
  await page.getByRole('button', { name: /^Export / }).click()
  await expect(page.getByText('Export ready')).toBeVisible({ timeout: 30_000 })
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('a[download]').click()])
  expect(download.suggestedFilename()).toMatch(/^PRODUCT-html-.*\.zip$/)
  await ctx.close()
})

test('two-factor sign-in', async ({ browser }) => {
  const member = await login(browser, MEMBER)
  await member.goto('/settings')
  await member.getByRole('button', { name: 'Set up two-factor authentication' }).click()
  const secret = (await member.locator('.mfa-setup code').textContent())!.replace(/\s/g, '')
  await member.locator('.mfa-setup .otp-input').fill(totp(secret))
  await member.getByRole('button', { name: 'Turn on' }).click()
  await expect(member.locator('.recovery-codes code')).toHaveCount(10)
  await member.context().close()

  const ctx = await browser.newContext()
  const p = await ctx.newPage()
  await p.goto('/login')
  await p.locator('input[autocomplete=username]').fill(MEMBER.email)
  await p.locator('input[type=password]').fill(MEMBER.password)
  await p.getByRole('button', { name: 'Log in' }).click()
  await expect(p.getByRole('heading', { name: 'Two-factor sign-in' })).toBeVisible()
  // the enrolment code is used up; the next step's code is within the accepted window
  await p.locator('.otp-input').fill(totp(secret, 1))
  await p.getByRole('button', { name: 'Verify' }).click()
  await p.waitForURL('/')
  expect(await p.evaluate(async () => (await (await fetch('/api/me')).json()).user?.email)).toBe(MEMBER.email)
  await ctx.close()
  void pageId
})

test('find and replace in the editor', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.locator('p').first().click()
  await page.keyboard.press('Control+h')
  await page.locator('.find-bar input[data-role=find]').fill('mobile app')
  await expect(page.locator('.find-count')).toHaveText('1 of 1')
  await expect(page.locator('.ProseMirror .find-current')).toHaveText('mobile app')
  await page.locator('.find-bar input[data-role=replace]').fill('iOS app')
  await page.locator('.find-bar').getByRole('button', { name: 'All' }).click()
  await expect(page.locator('.find-count')).toHaveText('No results')
  await expect(editor).toContainText('ship the iOS app')
  await page.keyboard.press('Escape')
  await expect(page.locator('.find-bar')).toHaveCount(0)
  await ctx.close()
})

test('find in the page scrolls to the match and finds mentions, which replacing leaves alone', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  const id = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()).user
    const para = (...content: object[]) => ({ type: 'paragraph', content })
    const text = (t: string) => ({ type: 'text', text: t })
    const lines = Array.from({ length: 80 }, (_, i) => para(text(i % 30 === 20 ? `lighthouse ${i}` : `line ${i}`)))
    const closed = { type: 'details', content: [{ type: 'detailsSummary', content: [text('More')] }, { type: 'detailsContent', content: [para(text('hidden treasure'))] }] }
    const content = { type: 'doc', content: [...lines, closed, para(text('ask '), { type: 'mention', attrs: { id: me.id, label: me.name } }, text(' or Olivia'))] }
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'A long page', content }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  await expect(page.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
  const find = page.locator('.find-bar input[data-role=find]')
  const current = page.locator('.ProseMirror .find-current')
  for (const reading of [false, true]) {
    if (reading) {
      // without the last match selected, which the bar would start at
      await page.waitForTimeout(3000)
      await page.reload()
      await expect(page.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
      await page.getByRole('button', { name: 'Done editing', exact: true }).click()
    }
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Control+h')
    if (reading) await page.keyboard.press('Control+f')
    await find.fill('lighthouse')
    await expect(page.locator('.find-count')).toHaveText('1 of 2')
    await expect(current).toBeInViewport()
    await find.press('Enter')
    await expect(page.locator('.find-count')).toHaveText('2 of 2')
    await expect(current).toBeInViewport()
    await find.fill('treasure')
    await expect(current).toBeInViewport()
    await find.fill('@olivia ow')
    await expect(page.locator('.find-count')).toHaveText('1 of 1')
    await expect(current).toBeInViewport()
    if (!reading) {
      await find.fill('olivia')
      await expect(page.locator('.find-count')).toHaveText('1 of 2')
      await page.locator('.find-bar input[data-role=replace]').fill('Max')
      await page.locator('.find-bar').getByRole('button', { name: 'All' }).click()
      await expect(page.locator('.ProseMirror')).toContainText('ask @Olivia Owner or Max')
    }
    await page.keyboard.press('Escape')
    await expect(page.locator('.find-bar')).toHaveCount(0)
  }
  await ctx.close()
})

test('phone layout never scrolls sideways', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, viewport: { width: 390, height: 844 } })
  const page = await ctx.newPage()
  for (const url of ['/', pageUrl, '/search?q=mobile', '/spaces', '/people', '/admin/users', '/settings', `${pageUrl}/history`]) {
    await page.goto(url)
    await page.waitForLoadState('networkidle').catch(() => {})
    const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }))
    expect(sw, `${url} is ${sw}px wide on a ${cw}px screen`).toBeLessThanOrEqual(cw)
  }
  await ctx.close()
})

test('template instructions, decisions and the decision log', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const create = (body: object) =>
    page.evaluate(async (b) => {
      const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify(b) })
      return (await r.json()).id as string
    }, body)
  // the decision template carries instructions: visible while editing, replaced by typing
  const decision = await create({ spaceKey: 'PRODUCT', templateId: 'builtin:decision', title: 'Decision: launch region' })
  await page.goto(`/pages/${decision}`)
  const hint = page.locator('.ProseMirror .instructional-text')
  await expect(hint).toHaveCount(3, { timeout: 20_000 })
  await hint.nth(1).click()
  await page.keyboard.press('Backspace')
  await page.keyboard.type('/decision')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Launch in Europe first')
  await expect(page.locator('.ProseMirror li[data-type="decisionItem"]')).toContainText('Launch in Europe first')
  await expect(hint).toHaveCount(2)
  // exports leave the remaining instructions out
  await expect
    .poll(async () => page.evaluate(async (id) => (await fetch(`/api/pages/${id}/export?format=md`)).text(), decision), { timeout: 15_000 })
    .toContain('Launch in Europe first')
  const md = await page.evaluate(async (id) => (await fetch(`/api/pages/${id}/export?format=md`)).text(), decision)
  expect(md).not.toContain('easier or harder')

  // a decision log on another page lists it
  const log = await create({ spaceKey: 'PRODUCT', title: 'Decisions', blank: true })
  await page.goto(`/pages/${log}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/decisionrep')
  await page.keyboard.press('Enter')
  await expect(page.locator('.macro-table')).toContainText('Launch in Europe first', { timeout: 15_000 })
  await ctx.close()
})

test('a template asks for its variables before creating the page', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/spaces/PRODUCT')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  const dialog = page.locator('.modal')
  await dialog.getByRole('button', { name: /^Incident postmortem/ }).click()
  await expect(dialog).toContainText('New page: Incident postmortem')
  await dialog.getByLabel('Incident').fill('Checkout outage')
  await dialog.getByRole('button', { name: 'Create page' }).click()
  await expect(page).toHaveURL(/\/(pages|wiki)\//)
  await expect(page.locator('textarea.page-title')).toHaveValue('Postmortem: Checkout outage', { timeout: 15_000 })
  await ctx.close()
})

/** A stand-in for diagrams.net that speaks its embed protocol: it asks for the diagram, then
 * "saves" an edited one with the given label and returns a PNG for the export. */
async function drawioStandIn(ctx: BrowserContext, label: string) {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  await ctx.route('https://embed.diagrams.net/**', (route) =>
    // like the real one: a referrer from an address with a port (this wiki's) gets a 403 (issue #16)
    route.fulfill(/^https?:\/\/[^/]+:\d+/.test(route.request().headers()['referer'] ?? '') ? { status: 403, contentType: 'text/plain', body: 'Forbidden' } : {
      contentType: 'text/html',
      body: `<!doctype html><script>
        const send = (m) => parent.postMessage(JSON.stringify(m), '*')
        const edited = '<mxfile><diagram><mxGraphModel><root><mxCell id="2" value="${label}" vertex="1"/></root></mxGraphModel></diagram></mxfile>'
        addEventListener('message', (e) => {
          const m = JSON.parse(e.data)
          if (m.action === 'load') send({ event: 'save', xml: edited, exit: true })
          if (m.action === 'export') send({ event: 'export', format: 'png', xml: m.xml, data: 'data:image/png;base64,${png}' })
        })
        send({ event: 'init' })
      </script>`,
    }),
  )
}

async function blankPage(page: Page, title: string) {
  await page.goto('/')
  return page.evaluate(async (title) => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title, blank: true }) })
    return (await r.json()).id as string
  }, title)
}

test('a draw.io diagram is edited in the draw.io frame and saved with a preview', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  await drawioStandIn(ctx, 'Checkout service')
  const page = await ctx.newPage()
  const id = await blankPage(page, 'Architecture diagram')
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/draw.io')
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: /click to edit in draw.io/ }).click()
  // saved and closed: the preview shows, the diagram is in the page (and searchable)
  await expect(page.locator('.drawing-block img.drawing-preview')).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.drawio-modal')).toHaveCount(0)
  await expect
    .poll(async () => page.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 15_000 })
    .toContain('Checkout service')
  await ctx.close()
})

test('a draw.io address that redirects (app.diagrams.net) still opens the editor', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  await drawioStandIn(ctx, 'Payment gateway')
  // like the real one: app.diagrams.net sends embed mode on to embed.diagrams.net (a navigation,
  // not a 302: requests after a fulfilled redirect aren't routed to the stand-in)
  await ctx.route('https://app.diagrams.net/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: `<!doctype html><script>location.replace('https://embed.diagrams.net/' + location.search)</script>` }),
  )
  const page = await ctx.newPage()
  const id = await blankPage(page, 'Payment diagram')
  const setDrawio = (url: string) =>
    page.evaluate(async (url) => (await fetch('/api/admin/settings', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ drawioUrl: url }) })).status, url)
  expect(await setDrawio('https://app.diagrams.net')).toBe(200)
  try {
    await page.goto(`/pages/${id}`)
    const editor = page.locator('.ProseMirror[contenteditable="true"]')
    await expect(editor).toBeVisible({ timeout: 20_000 })
    await editor.click()
    await page.keyboard.type('/draw.io')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: /click to edit in draw.io/ }).click()
    await expect(page.locator('.drawing-block img.drawing-preview')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.drawio-modal')).toHaveCount(0)
    await expect
      .poll(async () => page.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 15_000 })
      .toContain('Payment gateway')
  } finally {
    expect(await setDrawio('https://embed.diagrams.net')).toBe(200)
  }
  await ctx.close()
})

test('text colour from the selection menu and a three-column layout', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Colours', markdown: 'Ship the release today' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toContainText('Ship the release today', { timeout: 20_000 })
  await editor.getByText('Ship the release today').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await expect.poll(() => page.evaluate(() => String(window.getSelection()))).toBe('Ship the release today')
  await page.locator('.bubble').getByRole('button', { name: 'Text colour, highlight, alignment and indentation' }).click()
  await page.locator('.bubble').getByRole('button', { name: 'Text colour Red' }).click()
  await expect(editor.locator('span[style*="color"]')).toHaveText('Ship the release today')
  await page.keyboard.press('End')
  // the editor has taken in the collapsed selection once the selection menu is gone
  await expect(page.locator('.bubble')).toBeHidden()
  await page.keyboard.press('Enter')
  await page.keyboard.type('/three')
  await page.keyboard.press('Enter')
  await expect(page.locator('.ProseMirror .columns[data-layout="three_equal"] > .column')).toHaveCount(3)
  await expect
    .poll(async () => page.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 15_000 })
    .toMatch(/#d14343[\s\S]*three_equal|three_equal[\s\S]*#d14343/)
  // Tab at the start of a paragraph indents it (even right after Home)
  await editor.getByText('Ship the release today').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Tab')
  await expect(editor.locator('p[data-indent="1"]')).toContainText('Ship the release today')
  await expect
    .poll(async () => page.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 15_000 })
    .toMatch(/"indent":1\},"content":\[\{"marks":\[[^\]]*\],"text":"Ship the release today"/)
  await ctx.close()
})

test('the formatting toolbar sets styles, undoes, and can be hidden', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Toolbar', markdown: 'Launch plan' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toContainText('Launch plan', { timeout: 20_000 })
  const toolbar = page.getByRole('toolbar', { name: 'Formatting' })
  await editor.getByText('Launch plan').click()
  await toolbar.getByLabel('Paragraph style').selectOption('h2')
  await expect(editor.locator('h2')).toHaveText('Launch plan')
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
  await toolbar.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await expect(editor.locator('h2 strong')).toHaveText('Launch plan')
  await expect(toolbar.getByRole('button', { name: 'Bold (Ctrl+B)' })).toHaveAttribute('aria-pressed', 'true')
  await toolbar.getByRole('button', { name: 'Undo (Ctrl+Z)' }).click()
  await expect(editor.locator('h2, strong')).toHaveCount(0)
  // hidden for this browser until shown again
  await toolbar.getByRole('button', { name: 'Hide the toolbar' }).click()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Show the formatting toolbar' })).toBeVisible({ timeout: 20_000 })
  await expect(toolbar).toHaveCount(0)
  await page.getByRole('button', { name: 'Show the formatting toolbar' }).click()
  await expect(toolbar).toBeVisible()
  await ctx.close()
})

test('a search box and a create-page button inside a page', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Team hub', blank: true }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/create-page')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/search')
  await page.keyboard.press('Enter')
  // the button offers the templates, for a page below this one
  await page.locator('.macro-create button').click()
  await expect(page.locator('.modal')).toContainText('Create a page')
  await page.keyboard.press('Escape')
  // the search box searches this space
  const box = page.locator('.macro-search input')
  await box.fill('roadmap')
  await box.press('Enter')
  await expect(page).toHaveURL(/\/search\?q=roadmap&space=PRODUCT/)
  await ctx.close()
})

test('a page includes another one, or only its excerpt, and shows its changes', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const create = (title: string, content: unknown) =>
    page.evaluate(async ([title, content]) => {
      const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title, ...(content ? { content } : { blank: true }) }) })
      return (await r.json()).id as string
    }, [title, content] as const)
  const checklist = (step: string) => ({ type: 'doc', content: [para('Before anything else:'), { type: 'excerpt', content: [para(step)] }, para('Then tag the release.')] })
  const source = await create('Release checklist', checklist('Freeze the main branch.'))
  const host = await create('Release day', null)
  await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/search?q=release%20checklist', { headers: { 'x-wikicraft': '1' } })).json()).length)).toBeGreaterThan(0)

  await page.goto(`/pages/${host}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.type('/include')
  await page.keyboard.press('Enter')
  await page.getByLabel('Find the page to include').fill('release checklist')
  await page.locator('.include-hits button', { hasText: 'Release checklist' }).click()
  const included = page.locator('.include-block .included-content')
  await expect(included).toContainText('Then tag the release.')
  await expect(included).toContainText('Freeze the main branch.')
  // only the excerpt
  await page.getByLabel('What to include').selectOption('excerpt')
  await expect(included).toHaveText('Freeze the main branch.')
  // the included page changes: the next visit shows the new text
  await page.evaluate(async ([id, content]) => {
    await fetch(`/api/pages/${id}/content`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ content }) })
  }, [source, checklist('Freeze main and announce it.')] as const)
  await page.reload()
  await expect(page.locator('.include-block .included-content')).toHaveText('Freeze main and announce it.', { timeout: 20_000 })
  await ctx.close()
})

test('history compares two versions word by word, inline or side by side', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    const r = await fetch('/api/pages', { method: 'POST', headers: h, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Pricing', markdown: 'Plans start at ten euros per seat.\n\nAnnual billing only.' }) })
    const pid = (await r.json()).id as string
    await fetch(`/api/pages/${pid}/content`, { method: 'PUT', headers: h, body: JSON.stringify({ markdown: 'Plans start at twelve euros per seat.\n\nAnnual billing only.' }) })
    return pid
  })
  await page.goto(`/pages/${id}/history`)
  await expect(page.locator('.diff-line.changed del')).toHaveText('ten')
  await expect(page.locator('.diff-line.changed ins')).toHaveText('twelve')
  await expect(page.getByText('1 change', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Side by side' }).click()
  await expect(page.locator('.diff-split del')).toHaveText('ten')
  await expect(page.locator('.diff-split ins')).toHaveText('twelve')
  await page.getByLabel('Show unchanged').uncheck()
  await expect(page.locator('.diff-split')).not.toContainText('Annual billing')
  await ctx.close()
})

test('a page moves to another space from the page menu', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    await fetch('/api/spaces', { method: 'POST', headers: h, body: JSON.stringify({ key: 'OPS', name: 'Operations' }) })
    const r = await fetch('/api/pages', { method: 'POST', headers: h, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'On-call guide', markdown: 'Who to call' }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Move…').click()
  await page.getByLabel('Space').selectOption('OPS')
  await page.locator('.modal').getByRole('button', { name: 'Move' }).click()
  await expect
    .poll(async () => page.evaluate(async (pid) => (await (await fetch(`/api/pages/${pid}`)).json()).spaceKey, id), { timeout: 15_000 })
    .toBe('OPS')
  await ctx.close()
})

test('renaming the home page offers to rename its space too (#36)', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const home = await page.evaluate(async () => {
    const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    const r = await fetch('/api/spaces', { method: 'POST', headers: h, body: JSON.stringify({ key: 'APT', name: 's' }) })
    return (await r.json()).homePageId as string
  })
  await page.goto(`/pages/${home}`)
  const title = page.locator('textarea.page-title')
  await expect(title).toBeEditable({ timeout: 20_000 })
  page.once('dialog', (d) => d.accept())
  await title.fill('Apartment')
  await title.blur()
  await expect(page.locator('.sidebar').getByText('Apartment', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(async () => page.evaluate(async () => (await (await fetch('/api/spaces/APT')).json()).name), { timeout: 15_000 })
    .toBe('Apartment')
  await ctx.close()
})

test('a table gets numbered rows from its toolbar', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const cell = (t: string, kind = 'tableCell') => ({ type: kind, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
    const content = { type: 'doc', content: [{ type: 'table', content: [
      { type: 'tableRow', content: [cell('Step', 'tableHeader')] },
      { type: 'tableRow', content: [cell('Unpack')] },
      { type: 'tableRow', content: [cell('Plug in')] },
    ] }] }
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Setup steps', content }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await editor.getByText('Unpack').click()
  await page.getByRole('button', { name: 'Numbered rows' }).click()
  const wrapper = page.locator('.tableWrapper')
  await expect(wrapper).toHaveAttribute('data-numbered', 'true')
  const label = await page.evaluate(() => getComputedStyle(document.querySelectorAll('.tableWrapper td')[1], '::before').content)
  expect(label).toContain('counter')
  await expect
    .poll(async () => page.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id), { timeout: 15_000 })
    .toContain('"numbered":true')
  await page.getByRole('button', { name: 'Numbered rows' }).click()
  await expect(wrapper).not.toHaveAttribute('data-numbered', 'true')
  await ctx.close()
})

test('a row and a column of a table have a menu: insert, move, duplicate, clear, delete', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 1280, height: 1000 })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const text = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] })
  const cell = (t: string, type = 'tableCell', attrs = {}) => ({ type, attrs, content: [text(t)] })
  const row = (...content: object[]) => ({ type: 'tableRow', content })
  const add = async (title: string, content: object[]) => {
    const r = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title, content: { type: 'doc', content } } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const id = await add('Shopping list', [text('Before'), { type: 'table', content: [
    row(cell('Item', 'tableHeader'), cell('Shop', 'tableHeader'), cell('Price', 'tableHeader')),
    row(cell('Bread'), cell('Baker'), cell('3')),
    row(cell('Milk'), { type: 'tableCell', content: [text('Dairy'), text('or market')] }, cell('2', 'tableCell', { background: '#dcfce7' })),
    row(cell('Soap'), cell('Market'), cell('5')),
  ] }])
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor.getByText('Bread')).toBeVisible()
  // each row as its texts, without the names at other people's cursors, headers in capitals
  const table = () => editor.locator('table').first().evaluate((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => [...c.querySelectorAll('p')].map((p) => [...p.childNodes].filter((n) => !(n as Element).className?.includes('caret')).map((n) => n.textContent).join('')).join(' ').replace(/\u2060/g, '').trim()).map((x, i) => (r.cells[i].tagName === 'TH' ? x.toUpperCase() : x)).join('|')))
  const choose = async (line: 'Row' | 'Column', at: string, item: string) => {
    await page.mouse.move(0, 0)
    await editor.getByText(at, { exact: true }).first().hover()
    await page.getByRole('button', { name: `${line} menu` }).click()
    await page.getByRole('group', { name: `${line} menu` }).getByRole('button', { name: item, exact: true }).click()
    await expect(page.getByRole('group', { name: `${line} menu` })).toHaveCount(0)
  }
  const start = ['ITEM|SHOP|PRICE', 'Bread|Baker|3', 'Milk|Dairy or market|2', 'Soap|Market|5']

  // the grip right beside a text is for that text, also in a cell
  await editor.getByText('Bread').hover()
  await page.getByRole('button', { name: 'Block menu' }).click()
  await page.getByRole('menu', { name: 'Block menu' }).getByRole('menuitem', { name: 'Duplicate' }).click()
  await expect.poll(async () => (await table())[1]).toBe('Bread Bread|Baker|3')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(table).toEqual(start)
  // the handles are never over each other or over the text
  const clear = async (texts: string[]) => { for (const at of texts) {
    await page.mouse.move(0, 0)
    await editor.getByText(at, { exact: true }).hover()
    await expect(page.locator('.table-handle')).toHaveCount(2)
    await page.waitForTimeout(200)
    const boxes = [...(await page.locator('.table-handle').all()), page.locator('.drag-grip'), editor.getByText(at, { exact: true })]
    const [row, column, grip, words] = await Promise.all(boxes.map(async (b) => (await b.boundingBox())!))
    const apart = (a: typeof row, b: typeof row) => a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1
    expect([at, apart(row, column), apart(row, grip), apart(column, grip), apart(row, words)]).toEqual([at, true, true, true, true])
  } }
  await clear(['Item', 'Bread', 'Milk', 'Dairy', 'or market', 'Soap', 'Price'])
  // nor beside a cell with several texts at the start of a row
  const long = await add('Notes in a table', [{ type: 'table', content: [
    row(cell('Note', 'tableHeader'), cell('Who', 'tableHeader')),
    row({ type: 'tableCell', content: [text('first'), text('second'), text('third')] }, cell('Ann')),
    row({ type: 'tableCell', content: [text('upper'), text('lower')] }, cell('Ben')),
  ] }])
  await page.goto(`/pages/${long}`)
  await clear(['Note', 'first', 'second', 'third', 'upper', 'lower', 'Ann'])
  await page.goto(`/pages/${id}`)
  await expect(editor.getByText('Bread')).toBeVisible()
  // the row's handle is there on the way to it, past the grip and over the margin
  for (const at of ['Bread', 'or market']) {
    await editor.getByText(at, { exact: true }).hover()
    const handle = page.getByRole('button', { name: 'Row menu' })
    await page.waitForTimeout(500) // (the page has just been opened)
    const to = (await handle.boundingBox())!
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 40 })
    await page.mouse.down()
    await page.mouse.up()
    await expect(page.getByRole('group', { name: 'Row menu' })).toBeVisible()
    await page.keyboard.press('Escape')
  }

  await page.waitForTimeout(600) // undo takes back what was done within half a second together
  await choose('Row', 'Milk', 'Duplicate row')
  await expect.poll(table).toEqual(['ITEM|SHOP|PRICE', 'Bread|Baker|3', 'Milk|Dairy or market|2', 'Milk|Dairy or market|2', 'Soap|Market|5'])
  expect(await editor.locator('td[style*="background"]').count()).toBe(2)
  const ids = await editor.locator('table p').evaluateAll((ps) => ps.map((p) => p.getAttribute('data-blockid')))
  expect(new Set(ids).size).toBe(ids.length)
  // the cursor is in the copy
  await page.keyboard.type('Oat ')
  await expect.poll(table).toEqual(['ITEM|SHOP|PRICE', 'Bread|Baker|3', 'Milk|Dairy or market|2', 'Oat Milk|Dairy or market|2', 'Soap|Market|5'])
  await choose('Row', 'Oat Milk', 'Move up')
  await choose('Row', 'Bread', 'Move down')
  await expect.poll(table).toEqual(['ITEM|SHOP|PRICE', 'Oat Milk|Dairy or market|2', 'Bread|Baker|3', 'Milk|Dairy or market|2', 'Soap|Market|5'])
  await choose('Row', 'Bread', 'Clear contents')
  await choose('Row', 'Oat Milk', 'Delete row')
  await choose('Row', 'Soap', 'Insert row above')
  await expect.poll(table).toEqual(['ITEM|SHOP|PRICE', '||', 'Milk|Dairy or market|2', '||', 'Soap|Market|5'])

  // a copy of the header is an ordinary row, and the header stays the first
  await choose('Row', 'Shop', 'Duplicate row')
  await expect.poll(async () => (await table()).slice(0, 2)).toEqual(['ITEM|SHOP|PRICE', 'Item|Shop|Price'])
  await choose('Row', 'Shop', 'Insert row below')
  await expect.poll(async () => (await table()).slice(0, 3)).toEqual(['ITEM|SHOP|PRICE', '||', 'Item|Shop|Price'])
  await page.mouse.move(0, 0)
  await editor.locator('th').first().hover()
  await page.getByRole('button', { name: 'Row menu' }).click()
  const menu = page.getByRole('group', { name: 'Row menu' })
  await expect(menu.getByRole('button', { name: 'Insert row above' })).toBeDisabled()
  await expect(menu.getByRole('button', { name: 'Move up' })).toBeDisabled()
  await expect(menu.getByRole('button', { name: 'Move down' })).toBeDisabled()
  await expect(page.locator('.table-line-mark')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  // columns
  await choose('Column', 'Milk', 'Move to the right')
  await choose('Column', 'Dairy', 'Duplicate column')
  await expect.poll(async () => (await table()).filter((r) => /shop|milk/i.test(r))).toEqual(['SHOP|SHOP|ITEM|PRICE', 'Shop|Shop|Item|Price', 'Dairy or market|Dairy or market|Milk|2'])
  await choose('Column', 'Milk', 'Move to the left')
  await choose('Column', 'Dairy', 'Delete column')
  await choose('Column', 'Dairy', 'Clear contents')
  await choose('Column', 'Milk', 'Insert column right')
  await expect.poll(async () => (await table()).filter((r) => /item|milk/i.test(r))).toEqual(['ITEM|||PRICE', 'Item|||Price', 'Milk|||2'])
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${id}`)).json()).content), { timeout: 15_000 }).toContain('Milk')

  // merged cells stay together
  const merged = await add('Merged cells', [{ type: 'table', content: [
    row(cell('Tall', 'tableCell', { rowspan: 2 }), cell('a')),
    row(cell('b')),
    row(cell('Wide', 'tableCell', { colspan: 2 })),
    row(cell('c'), cell('d')),
  ] }])
  await page.goto(`/pages/${merged}`)
  const can = async (line: 'Row' | 'Column', at: string) => {
    await page.mouse.move(0, 0)
    await editor.getByText(at, { exact: true }).hover()
    await page.getByRole('button', { name: `${line} menu` }).click()
    const names = await page.getByRole('group', { name: `${line} menu` }).locator('button:enabled').allInnerTexts()
    await page.keyboard.press('Escape')
    return names.map((n) => n.trim()).filter((n) => !n.startsWith('Insert'))
  }
  expect(await can('Row', 'b')).toEqual(['Delete row'])
  expect(await can('Row', 'Wide')).toEqual(['Move down', 'Duplicate row', 'Clear contents', 'Delete row'])
  expect(await can('Column', 'c')).toEqual(['Header column', 'Delete column'])
  await choose('Row', 'c', 'Move up')
  await expect.poll(table).toEqual(['Tall|a', 'b', 'c|d', 'Wide'])
  await choose('Row', 'b', 'Delete row')
  await expect.poll(table).toEqual(['Tall|a', 'c|d', 'Wide'])

  // a cell that goes on below stays when its first row is deleted
  const below = await add('Cells over rows and columns', [{ type: 'table', content: [
    row(cell('A', 'tableCell', { colspan: 2, rowspan: 2 }), cell('B')),
    row(cell('C', 'tableCell', { rowspan: 2 })),
    row(cell('D'), cell('E')),
    row(cell('F'), cell('G'), cell('H')),
  ] }])
  await page.goto(`/pages/${below}`)
  await choose('Row', 'C', 'Delete row')
  await expect.poll(table).toEqual(['A|B', 'D|E|C', 'F|G|H'])

  // beside merged cells the handle of the row and column under the mouse stays on the way to it
  const wide = await add('Grouped', [{ type: 'table', content: [
    row(cell('Group', 'tableHeader'), cell('Both', 'tableHeader', { colspan: 2 })),
    row(cell('Fruit', 'tableCell', { rowspan: 2 }), cell('apple'), cell('red')),
    row(cell('pear'), cell('green')),
  ] }])
  await page.goto(`/pages/${wide}`)
  await expect(editor.getByText('pear')).toBeVisible()
  await page.waitForTimeout(500)
  const walk = async (line: 'Row' | 'Column', at: string, item: string) => {
    await editor.getByText(at, { exact: true }).hover()
    await page.waitForTimeout(200)
    const to = (await page.getByRole('button', { name: `${line} menu` }).boundingBox())!
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 40 })
    await page.mouse.down()
    await page.mouse.up()
    await page.getByRole('group', { name: `${line} menu` }).getByRole('button', { name: item }).click()
  }
  await walk('Row', 'pear', 'Delete row')
  await expect.poll(table).toEqual(['GROUP|BOTH', 'Fruit|apple|red'])
  await walk('Column', 'red', 'Delete column')
  await expect.poll(table).toEqual(['GROUP|BOTH', 'Fruit|apple'])
  await page.goto(`/pages/${merged}`)
  await expect(editor.getByText('Wide')).toBeVisible()

  // the menu stays with its row when somebody else adds one above
  const other = await ctx.newPage()
  await other.goto(`/pages/${merged}`)
  const theirs = other.locator('.ProseMirror[contenteditable="true"]')
  await expect(theirs.getByText('Wide')).toBeVisible()
  await page.mouse.move(0, 0)
  await editor.getByText('Wide').hover()
  await page.getByRole('button', { name: 'Row menu' }).click()
  await theirs.getByText('Wide').hover()
  await other.getByRole('button', { name: 'Row menu' }).click()
  await other.getByRole('group', { name: 'Row menu' }).getByRole('button', { name: 'Insert row above' }).click()
  await expect.poll(table).toEqual(['Tall|a', 'c|d', '|', 'Wide'])
  // and beside it
  await expect.poll(async () => {
    const [m, h] = await Promise.all([page.getByRole('group', { name: 'Row menu' }).boundingBox(), page.getByRole('button', { name: 'Row menu' }).boundingBox()])
    return Math.abs(m!.y - h!.y - h!.height)
  }).toBeLessThan(8)
  await page.getByRole('group', { name: 'Row menu' }).getByRole('button', { name: 'Clear contents' }).click()
  await expect.poll(table).toEqual(['Tall|a', 'c|d', '|', ''])
  await other.close()
  // in a low window the whole menu can be reached
  await page.setViewportSize({ width: 900, height: 330 })
  await page.mouse.move(0, 0)
  await editor.getByText('Tall').hover()
  await page.getByRole('button', { name: 'Row menu' }).click()
  const low = (await page.getByRole('group', { name: 'Row menu' }).boundingBox())!
  expect(low.y).toBeGreaterThanOrEqual(0)
  expect(low.y + low.height).toBeLessThanOrEqual(330)
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1280, height: 1000 })

  // they go when the mouse leaves the table, also to its right
  await editor.getByText('Tall').hover()
  await expect(page.locator('.table-handle')).toHaveCount(2)
  const box = (await editor.locator('table').boundingBox())!
  await page.mouse.move(box.x + box.width + 12, box.y + 20)
  await expect(page.locator('.table-handle')).toHaveCount(0)

  // a row that is scrolled under the head of the page takes its handle with it
  const tall = await add('Many rows', [{ type: 'table', content: Array.from({ length: 60 }, (_, n) => row(cell(`line ${n}`), cell('x'))) }])
  await page.goto(`/pages/${tall}`)
  await expect(editor.getByText('line 5', { exact: true })).toBeVisible()
  await page.waitForTimeout(500)
  await editor.getByText('line 5', { exact: true }).hover()
  const mark = page.locator('.table-handle[data-axis="row"]')
  await mark.click()
  const top = await page.locator('.main').evaluate((m) => m.getBoundingClientRect().top + parseFloat(getComputedStyle(m.querySelector('.editor-root')!).getPropertyValue('--sticky-top')))
  const middle = async () => editor.getByText('line 5', { exact: true }).evaluate((p) => { const b = p.closest('tr')!.getBoundingClientRect(); return (b.top + b.bottom) / 2 })
  const scrollTo = async (y: number) => page.locator('.main').evaluate((m, by) => m.scrollBy(0, by), await middle() - y)
  await scrollTo(top + 10)
  await expect(mark).toBeVisible()
  await scrollTo(top - 10)
  await expect(mark).toBeHidden()
  await page.keyboard.press('Escape')

  // whoever only reads the page has no handles
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${merged}`)).json()).content), { timeout: 15_000 }).not.toContain('Wide')
  await page.goto(`/pages/${merged}`)
  await expect(editor).toBeVisible()
  await page.getByRole('button', { name: 'Done editing' }).click()
  const read = page.locator('.ProseMirror[contenteditable="false"]')
  await read.getByText('Tall').hover()
  await page.waitForTimeout(300)
  await expect(page.locator('.table-handle')).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('the first row and column of a table become headers and ordinary again', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 1280, height: 1000 })
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const cell = (t: string, type = 'tableCell', attrs = {}) => ({ type, attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
  const row = (...content: object[]) => ({ type: 'tableRow', content })
  const add = async (title: string, content: object[]) => {
    const r = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title, content: { type: 'doc', content: [{ type: 'table', content }] } } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const id = await add('Opening hours', [
    row(cell('Day', 'tableHeader'), cell('From', 'tableHeader'), cell('To', 'tableHeader')),
    row(cell('Monday'), cell('nine'), cell('five', 'tableCell', { background: '#dcfce7' })),
    row(cell('Friday'), cell('ten'), cell('four')),
  ])
  await page.goto(`/pages/${id}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor.getByText('Monday')).toBeVisible()
  // H for each header cell
  const kinds = () => editor.locator('table').first().evaluate((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => (c.tagName === 'TH' ? 'H' : '.')).join('')).join(' '))
  const open = async (line: 'Row' | 'Column', at: string) => {
    await page.mouse.move(0, 0)
    await editor.getByText(at, { exact: true }).hover()
    await page.getByRole('button', { name: `${line} menu` }).click()
    return page.getByRole('group', { name: `${line} menu` })
  }
  const toggle = async (line: 'Row' | 'Column', at: string, on: boolean) => {
    const entry = (await open(line, at)).getByRole('button', { name: `Header ${line.toLowerCase()}`, exact: true })
    await expect(entry).toHaveAttribute('aria-pressed', String(on))
    await entry.click()
  }
  const bar = (name: string) => page.locator('.table-menu').getByRole('button', { name, exact: true })

  // the toolbar shows what is on wherever in the table the cursor is
  await editor.getByText('ten').click()
  await expect(bar('Header row')).toHaveAttribute('aria-pressed', 'true')
  await expect(bar('Header col')).toHaveAttribute('aria-pressed', 'false')
  await toggle('Row', 'From', true)
  await expect.poll(kinds).toBe('... ... ...')
  await expect(bar('Header row')).toHaveAttribute('aria-pressed', 'false')
  // the cursor stayed in its cell
  await page.keyboard.press('End')
  await page.keyboard.type('ish')
  await expect(editor.getByText('tenish')).toBeVisible()
  await toggle('Row', 'From', false)
  await expect.poll(kinds).toBe('HHH ... ...')
  // with both, the corner stays a header until neither is on
  await toggle('Column', 'Monday', false)
  await expect.poll(kinds).toBe('HHH H.. H..')
  await toggle('Row', 'To', true)
  await expect.poll(kinds).toBe('H.. H.. H..')
  await bar('Header row').click()
  await expect.poll(kinds).toBe('HHH H.. H..')
  await expect(bar('Header col')).toHaveAttribute('aria-pressed', 'true')
  await page.waitForTimeout(700) // (what is changed right after each other is undone together)
  await bar('Header col').click()
  await expect.poll(kinds).toBe('HHH ... ...')
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(kinds).toBe('HHH H.. H..')
  // texts and colours are the same as before
  await expect(editor.locator('td, th')).toHaveText([/Day/, /From/, /To/, /Monday/, /nine/, /five/, /Friday/, /tenish/, /four/])
  await expect(editor.locator('td[data-background]')).toHaveCount(1)
  // only the first row and column have the entry
  for (const [line, at] of [['Row', 'Monday'], ['Column', 'nine']] as const) {
    const menu = await open(line, at)
    await expect(menu.getByRole('button', { name: /^Delete/ })).toBeVisible()
    await expect(menu.getByRole('button', { name: /^Header/ })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }

  // the page doesn't scroll to a cursor that is far away
  await page.goto(`/pages/${await add('Long list', [row(cell('Name', 'tableHeader'), cell('Place', 'tableHeader')), ...Array.from({ length: 60 }, (_, n) => row(cell(`entry ${n}`), cell('x')))])}`)
  await editor.getByText('entry 55', { exact: true }).click()
  await page.locator('.main').evaluate((m) => m.scrollTo(0, 0))
  await page.waitForTimeout(500)
  await toggle('Row', 'Place', true)
  await expect.poll(async () => (await kinds()).slice(0, 5)).toBe('.. ..')
  await page.waitForTimeout(300)
  expect(await page.locator('.main').evaluate((m) => m.scrollTop)).toBe(0)

  // a table of a single row, and one whose first row is one merged cell beside a header column
  await page.goto(`/pages/${await add('One row', [row(cell('left', 'tableHeader'), cell('right', 'tableHeader'))])}`)
  await expect(editor.getByText('left')).toBeVisible()
  await toggle('Row', 'left', true)
  await expect.poll(kinds).toBe('..')
  await page.goto(`/pages/${await add('Merged title', [row(cell('title', 'tableHeader', { colspan: 2 })), row(cell('name', 'tableHeader'), cell('value'))])}`)
  await expect(editor.getByText('title')).toBeVisible()
  await toggle('Row', 'title', true)
  await expect.poll(kinds).toBe('. H.')
  expect(errors).toEqual([])
  await ctx.close()
})

test('a row and a column of a table are dragged to another place', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 1280, height: 900 })
  const cell = (t: string, type = 'tableCell', attrs = {}) => ({ type, attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
  const row = (...content: object[]) => ({ type: 'tableRow', content })
  const add = async (title: string, content: object[]) => {
    const r = await ctx.request.post('/api/pages', { headers: { 'x-wikicraft': '1' }, data: { spaceKey: 'PRODUCT', title, content: { type: 'doc', content: [{ type: 'table', content }] } } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  const table = () => editor.locator('table').first().evaluate((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => c.querySelector('p')!.textContent).join('|')))
  const open = async (id: string, text: string) => {
    await page.goto(`/pages/${id}`)
    await expect(editor.getByText(text, { exact: true })).toBeVisible()
    await page.waitForTimeout(500) // (the page has just been opened)
  }
  const drop = page.locator('.table-line-drop')
  /** Takes the handle of the row or column of `at` to the start or end of the one of `to`. */
  const drag = async (axis: 'row' | 'column', at: string, to: string, end: boolean) => {
    await editor.getByText(at, { exact: true }).hover()
    const handle = page.locator(`.table-handle[data-axis="${axis}"]`)
    const from = (await handle.boundingBox())!
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2, { steps: 20 })
    await page.mouse.down()
    const goal = (await editor.locator('td, th').filter({ hasText: new RegExp(`^${to}$`) }).boundingBox())!
    const [x, y] = axis === 'row' ? [from.x + 40, goal.y + (end ? goal.height - 3 : 3)] : [goal.x + (end ? goal.width - 3 : 3), from.y + 40]
    await page.mouse.move(x, y, { steps: 15 })
    await page.waitForTimeout(100)
  }
  const id = await add('Packing', [
    row(cell('What', 'tableHeader'), cell('Who', 'tableHeader'), cell('Room', 'tableHeader')),
    row(cell('Lamps'), cell('Ann'), cell('A')),
    row(cell('Books'), cell('Ben'), cell('B')),
    row(cell('Chairs'), cell('Eve'), cell('C')),
    row(cell('Plants'), cell('Max'), cell('D')),
  ])
  await open(id, 'Lamps')
  const start = ['What|Who|Room', 'Lamps|Ann|A', 'Books|Ben|B', 'Chairs|Eve|C', 'Plants|Max|D']

  await drag('row', 'Ann', 'Chairs', true)
  // the line is where the row will be
  const at = (await drop.boundingBox())!
  const chairs = (await editor.locator('tr').filter({ hasText: 'Chairs' }).boundingBox())!
  expect(Math.abs(at.y + at.height / 2 - chairs.y - chairs.height)).toBeLessThan(3)
  await page.mouse.up()
  await expect(drop).toHaveCount(0)
  await expect.poll(table).toEqual([start[0], start[2], start[3], start[1], start[4]])
  // no menu after dragging, but still one after a click
  await expect(page.getByRole('group', { name: 'Row menu' })).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+z')
  await expect.poll(table).toEqual(start)
  await editor.getByText('Lamps', { exact: true }).hover()
  await page.getByRole('button', { name: 'Row menu' }).click()
  await expect(page.getByRole('group', { name: 'Row menu' })).toBeVisible()
  await page.keyboard.press('Escape')

  // nothing goes above the header: the nearest place is below it
  await page.waitForTimeout(600)
  await drag('row', 'Plants', 'What', false)
  await page.mouse.up()
  await expect.poll(table).toEqual([start[0], start[4], start[1], start[2], start[3]])

  // the header itself has nowhere to go
  await drag('row', 'What', 'Books', true)
  await expect(drop).toHaveCount(0)
  await expect(page.locator('.table-handle[data-axis="row"]')).toHaveCSS('cursor', 'not-allowed')
  await page.mouse.up()

  // Esc leaves the row where it is
  await drag('row', 'Plants', 'Chairs', true)
  await expect(drop).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(drop).toHaveCount(0)
  await page.mouse.up()
  await page.waitForTimeout(200)
  expect(await table()).toEqual([start[0], start[4], start[1], start[2], start[3]])

  await drag('column', 'Room', 'What', false)
  await expect(drop).toBeVisible()
  await page.mouse.up()
  await expect.poll(table).toEqual(['Room|What|Who', 'D|Plants|Max', 'A|Lamps|Ann', 'B|Books|Ben', 'C|Chairs|Eve'])
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${id}`)).json()).content).replace(/.*?"text":"(.*?)"/g, '$1 '), { timeout: 15_000 }).toMatch(/^Room What Who D Plants/)

  // merged cells stay together: the row goes beside them, never between
  const merged = await add('Merged rows', [
    row(cell('Tall', 'tableCell', { rowspan: 2 }), cell('a')),
    row(cell('b')),
    row(cell('c'), cell('d')),
  ])
  await open(merged, 'Tall')
  await drag('row', 'c', 'a', true)
  // (nearer to the place between the two)
  const a = (await editor.locator('td').filter({ hasText: /^a$/ }).boundingBox())!
  await page.mouse.move(700, a.y + a.height - 8, { steps: 5 })
  await page.waitForTimeout(100)
  await page.mouse.up()
  await expect.poll(table).toEqual(['c|d', 'Tall|a', 'b'])
  await drag('row', 'b', 'c', false)
  await expect(drop).toHaveCount(0)
  await expect(page.locator('.table-handle[data-axis="row"]')).toHaveCSS('cursor', 'not-allowed')
  await page.mouse.up()
  expect(await table()).toEqual(['c|d', 'Tall|a', 'b'])

  // a long table scrolls along
  const long = await add('Long list', Array.from({ length: 60 }, (_, n) => row(cell(`line ${n}`), cell('x'))))
  await open(long, 'line 3')
  await editor.getByText('line 3', { exact: true }).hover()
  await page.locator('.table-handle[data-axis="row"]').hover()
  await page.mouse.down()
  await page.mouse.move(600, 895, { steps: 10 })
  await expect(editor.getByText('line 59', { exact: true })).toBeInViewport({ timeout: 15_000 })
  const last = (await editor.getByText('line 59', { exact: true }).boundingBox())!
  await page.mouse.move(600, last.y + last.height + 12, { steps: 5 })
  await page.waitForTimeout(500)
  await page.mouse.up()
  await expect.poll(async () => (await table()).slice(-2)).toEqual(['line 59|x', 'line 3|x'])
  await ctx.close()
})

test('a reader sorts a table by a column; the header stays in view', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const reader = { email: 'rosa@e2e.test', password: 'reader-pass-1' }
  const id = await page.evaluate(async (reader) => {
    const json = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    await fetch('/api/users', { method: 'POST', headers: json, body: JSON.stringify({ ...reader, name: 'Rosa Reader', role: 'member' }) })
    const cell = (t: string, kind = 'tableCell') => ({ type: kind, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] })
    const rows = [{ type: 'tableRow', content: [cell('Office', 'tableHeader'), cell('People', 'tableHeader')] }]
    const data: [string, string][] = [['Bern', '40'], ['Aarau', '9'], ['Chur', '120'], ...Array.from({ length: 30 }, (_, i) => [`Zone ${i + 10}`, String(200 + i)] as [string, string])]
    for (const [o, n] of data) rows.push({ type: 'tableRow', content: [cell(o), cell(n)] })
    const r = await fetch('/api/pages', { method: 'POST', headers: json, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Offices', content: { type: 'doc', content: [{ type: 'table', content: rows }] } }) })
    const pid = (await r.json()).id as string
    // only the owner edits this page: everyone else reads it
    const me = await (await fetch('/api/me')).json()
    await fetch(`/api/pages/${pid}/restrictions`, { method: 'PUT', headers: json, body: JSON.stringify({ restrictions: [{ kind: 'edit', subjectType: 'user', subjectId: me.user.id }] }) })
    return pid
  }, reader)
  await ctx.close()

  const p = await login(browser, reader)
  await p.goto(`/pages/${id}`)
  await expect(p.locator('.ProseMirror[contenteditable="false"] .tableWrapper[data-sortable]')).toBeVisible({ timeout: 20_000 })
  const column = (i: number) => p.locator('.tableWrapper > table:visible tbody tr td:nth-child(' + (i + 1) + ')')
  await p.locator('th', { hasText: 'People' }).click()
  await expect(column(1).first()).toHaveText('9')
  await expect(p.locator('.table-sorted-copy th', { hasText: 'People' })).toHaveAttribute('aria-sort', 'ascending')
  await p.locator('.table-sorted-copy th', { hasText: 'People' }).click()
  await expect(column(1).first()).toHaveText('229')
  await p.locator('.table-sorted-copy th', { hasText: 'Office' }).click()
  await expect(column(0).first()).toHaveText('Aarau')
  // the page itself didn't change
  const stored = await p.evaluate(async (pid) => JSON.stringify((await (await fetch(`/api/pages/${pid}`)).json()).content), id)
  expect(stored.indexOf('Bern')).toBeLessThan(stored.indexOf('Aarau'))
  // scrolled to the end of the table, its header row is still in view below the page header
  await column(0).last().scrollIntoViewIfNeeded()
  const gap = await p.evaluate(() => document.querySelector('.table-sorted-copy th')!.getBoundingClientRect().top - document.querySelector('.page-header')!.getBoundingClientRect().bottom)
  expect(Math.abs(gap)).toBeLessThan(2)
  await p.context().close()
})

test('an imported Roadmap Planner shows its lanes, bars and milestones', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const id = await page.evaluate(async () => {
    const data = {
      title: 'Release plan',
      timeline: { startDate: '2027-01-04 00:00:00', endDate: '2027-07-01 00:00:00', displayOption: 'MONTH' },
      lanes: [
        { title: 'Web', color: { lane: '#f6c342', bar: '#fadb8e', text: '#594300' }, bars: [{ title: 'Search', startDate: '2027-01-01 00:00:00', duration: 2, rowIndex: 0 }, { title: 'Export', startDate: '2027-02-01 00:00:00', duration: 1.5, rowIndex: 1 }] },
        { title: 'Mobile', color: { lane: '#3b7fc4', bar: '#6c9fd3', text: '#ffffff' }, bars: [{ title: 'iOS', startDate: '2027-03-01 00:00:00', duration: 3, rowIndex: 0 }] },
      ],
      markers: [{ title: 'Launch', markerDate: '2027-05-15 00:00:00' }],
    }
    // as Confluence stores it: URL-encoded JSON in `source`
    const macro = { type: 'macro', attrs: { name: 'roadmap', params: { timeline: 'true', source: encodeURIComponent(JSON.stringify(data)) } } }
    const r = await fetch('/api/pages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'Release roadmap', content: { type: 'doc', content: [macro] } }) })
    return (await r.json()).id as string
  })
  await page.goto(`/pages/${id}`)
  const roadmap = page.locator('.live-macro[data-macro="roadmap"]')
  await expect(roadmap.locator('.roadmap-bar')).toHaveCount(3, { timeout: 20_000 })
  await expect(roadmap).toContainText('Release plan')
  await expect(roadmap.locator('.roadmap-lane-title')).toHaveText(['Web', 'Mobile'])
  await expect(roadmap.locator('.roadmap-marker')).toContainText('Launch')
  // bars sit where their dates are: "Export" starts a month after "Search", one row lower
  const [search, exp] = [await roadmap.locator('.roadmap-bar', { hasText: 'Search' }).boundingBox(), await roadmap.locator('.roadmap-bar', { hasText: 'Export' }).boundingBox()]
  expect(exp!.x - search!.x).toBeGreaterThan(80)
  expect(exp!.y).toBeGreaterThan(search!.y)
  await ctx.close()
})

test('blocks changed since your last visit are highlighted', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const erin = { email: 'erin@e2e.test', password: 'password-456' }
  const id = await page.evaluate(async (who) => {
    const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    await fetch('/api/users', { method: 'POST', headers: h, body: JSON.stringify({ ...who, name: 'Erin Editor', role: 'member' }) })
    const r = await fetch('/api/pages', { method: 'POST', headers: h, body: JSON.stringify({ spaceKey: 'PRODUCT', title: 'House rules', markdown: 'Rule one\n\nRule two' }) })
    const pid = (await r.json()).id as string
    // the owner has seen this version
    await fetch(`/api/pages/${pid}`)
    return pid
  }, erin)
  const other = await login(browser, erin)
  const st = await other.evaluate(async (pid) => {
    const r = await fetch(`/api/pages/${pid}/content`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-wikicraft': '1' }, body: JSON.stringify({ markdown: 'Rule one\n\nRule two, revised' }) })
    return r.status
  }, id)
  expect(st).toBe(200)
  await other.context().close()

  await page.goto(`/pages/${id}`)
  await expect(page.locator('.changed-banner')).toContainText('Changed since your last visit')
  await expect(page.locator('.ProseMirror .changed-block')).toHaveText('Rule two, revised', { timeout: 20_000 })
  await page.getByRole('button', { name: 'Hide highlights' }).click()
  await expect(page.locator('.ProseMirror .changed-block')).toHaveCount(0)
  await ctx.close()
})

test('page properties: typed values in a panel, and a properties report that filters by them', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/')
  const [launch, overview] = await page.evaluate(async () => {
    const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
    const create = async (title: string) => (await (await fetch('/api/pages', { method: 'POST', headers: h, body: JSON.stringify({ spaceKey: 'PRODUCT', title, markdown: title }) })).json()).id as string
    const hiring = await create('Hiring plan')
    await fetch(`/api/pages/${hiring}/properties`, { method: 'PUT', headers: h, body: JSON.stringify({ properties: [{ key: 'Status', type: 'select', value: 'Open' }, { key: 'Effort', type: 'number', value: 2 }] }) })
    return [await create('Launch plan'), await create('Plans overview')]
  })
  await page.goto(`/pages/${launch}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Add property').click()
  // a name already used in the space brings its type and values along
  await page.getByLabel('Property name').fill('Status')
  await expect(page.getByLabel('Property type')).toHaveValue('select')
  await page.getByLabel('Value').fill('Done')
  await page.getByRole('button', { name: 'Save' }).click()
  const props = page.getByRole('table', { name: 'Page properties' })
  await expect(props.locator('.prop-chip')).toHaveText('Done')
  await props.getByRole('button', { name: 'Add property' }).click()
  await page.getByLabel('Property name').fill('Effort')
  await page.getByLabel('Property type').selectOption('number')
  await page.getByLabel('Value').fill('5')
  await page.getByLabel('Value').press('Enter')
  await expect(props.getByRole('row')).toHaveCount(2)
  await expect(props).toContainText(/Effort\s*5/)

  await page.goto(`/pages/${overview}`)
  const editor = page.locator('.ProseMirror[contenteditable="true"]')
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/properties')
  await page.keyboard.press('Enter')
  const report = page.locator('[data-macro="detailssummary"]')
  await expect(report.locator('tbody')).toContainText('Hiring plan')
  await expect(report.locator('tbody')).toContainText('Launch plan')
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Filter' }).click()
  await settings.getByLabel('Property').selectOption('Effort')
  await settings.getByLabel('Condition').selectOption('>=')
  await settings.getByLabel('Value').fill('3')
  await settings.getByRole('button', { name: 'Add filter' }).click()
  await expect(report.locator('tr.table-row')).toHaveCount(1)
  await expect(report.locator('tbody')).toContainText('Launch plan')
  await settings.getByRole('button', { name: 'Remove the filter' }).click()
  await expect(report.locator('tbody')).toContainText('Hiring plan')
  await page.keyboard.press('Escape')
  await expect(settings).toHaveCount(0)

  // a board as a second view: moving a card changes the page's property
  await report.getByRole('button', { name: 'Add a view' }).click()
  await report.getByRole('group', { name: 'Add a view' }).getByRole('button', { name: 'Board' }).click()
  await expect(report.getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true')
  await report.getByRole('button', { name: 'View settings' }).click()
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Group by').selectOption('Status')
  await settings.getByLabel('Add a column').fill('Waiting')
  await settings.getByLabel('Add a column').press('Enter')
  await page.keyboard.press('Escape')
  const waiting = report.getByRole('region', { name: 'Waiting' })
  await expect(report.getByRole('region', { name: 'Done' })).toContainText('Launch plan')
  await report.getByLabel('Move “Launch plan” to').selectOption('Waiting')
  await expect(waiting).toContainText('Launch plan')
  // start the drag before the board scrolls to the other column (`dragTo` scrolls first)
  await waiting.locator('.board-title', { hasText: 'Launch plan' }).hover()
  const from = (await waiting.locator('.props-board-card', { hasText: 'Launch plan' }).boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height - 4)
  await page.mouse.down()
  await page.mouse.move(from.x + from.width / 2 - 12, from.y + from.height - 4, { steps: 4 })
  const target = report.getByRole('region', { name: 'Done' }).locator('header')
  await target.hover()
  await target.hover()
  await page.mouse.up()
  await expect(report.getByRole('region', { name: 'Done' })).toContainText('Launch plan')
  await expect(waiting).not.toContainText('Launch plan')

  // the open view is remembered (first let the server have the report's last change)
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${overview}`)).json()).content)).toContain('Waiting')
  await page.reload()
  await expect(report.getByRole('tab', { name: 'Board' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 })
  await report.getByRole('tab', { name: 'Table' }).click()
  await expect(report.locator('tbody')).toContainText('Hiring plan')
  await ctx.close()
})

test('a board wider than the page has a scrollbar that stays in view', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Many stages')
  // eight columns, the first one taller than the window
  for (let i = 0; i < 20; i++) {
    const id = await create(`Step ${i + 1}`, parent)
    await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Stage', type: 'select', value: `Stage ${Math.max(1, i - 11)}` }] } })
  }
  const views = JSON.stringify([
    { name: 'All', group: 'Stage' },
    { name: 'One', group: 'Stage', groupHidden: 'Stage 2, Stage 3, Stage 4, Stage 5, Stage 6, Stage 7, Stage 8' },
    { name: 'List', headings: 'Stage' },
  ])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', group: 'Stage', views } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const board = page.locator('.props-board')
  await expect(board.locator('.props-board-card')).toHaveCount(20)
  const bar = page.locator('.table-scrollbar')
  const atWindowBottom = async () => {
    const b = await bar.boundingBox()
    return b && Math.round(b.y + b.height) === page.viewportSize()!.height
  }
  await expect.poll(atWindowBottom).toBe(true)

  // dragged to the end, the last column is in view
  const last = page.getByRole('region', { name: 'Stage 8', exact: true })
  await expect(last).not.toBeInViewport()
  const thumb = (await bar.locator('.table-scrollbar-thumb').boundingBox())!
  await page.mouse.move(thumb.x + 10, thumb.y + 4)
  await page.mouse.down()
  await page.mouse.move(thumb.x + 2000, thumb.y + 4, { steps: 5 })
  await page.mouse.up()
  await expect(last).toBeInViewport({ ratio: 0.5 })

  // none for the views that fit the page
  await page.getByRole('tab', { name: 'One', exact: true }).click()
  await expect(board.locator('.props-board-col')).toHaveCount(1)
  await expect(bar).toHaveCount(0)
  await page.getByRole('tab', { name: 'All', exact: true }).click()
  await expect(bar).toHaveCount(1)
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(bar).toHaveCount(0)
  await page.getByRole('tab', { name: 'All', exact: true }).click()
  await expect(bar).toHaveCount(1)

  // gone with the page
  await page.getByRole('link', { name: 'Product', exact: false }).first().click()
  await expect(bar).toHaveCount(0)
  await ctx.close()
})

test('a properties report with many columns scrolls sideways instead of squeezing them', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Device comparison')
  const names = Array.from({ length: 16 }, (_, i) => `Criterion ${i + 1}`)
  for (const title of ['Model A', 'Model B']) {
    const id = await create(title, parent)
    const properties = names.map((key, i) => ({ key, type: 'select', value: i % 2 ? 'Internationalisation' : 'Yes' }))
    expect((await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })).ok()).toBe(true)
  }
  const views = JSON.stringify([
    { name: 'All', headings: names.join(', ') },
    { name: 'Few', headings: names.slice(0, 3).join(', ') },
  ])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const wrap = page.locator('[data-macro="detailssummary"] .macro-table-wrap')
  const bar = page.locator('.table-scrollbar')
  const wider = () => wrap.evaluate((el) => el.scrollWidth - el.clientWidth)
  await expect(wrap.locator('tr.table-row')).toHaveCount(2)
  await expect(wrap.getByRole('columnheader')).toHaveCount(17)
  // the names of the properties are on one line
  const heads = await wrap.getByRole('columnheader').evaluateAll((cells) => cells.map((c) => c.getBoundingClientRect().height))
  expect(Math.max(...heads)).toBeLessThan(45)
  expect(await wider()).toBeGreaterThan(500)
  await expect(bar).toBeVisible()
  // no label reaches into the next cell
  const spill = await wrap.locator('.board-tag').evaluateAll((tags) => tags.filter((t) => {
    const cell = t.closest('td')!.getBoundingClientRect()
    return t.scrollWidth > t.clientWidth || t.getBoundingClientRect().right > cell.right
  }).length)
  expect(spill).toBe(0)

  // a few columns share the width of the page, as before
  await page.getByRole('tab', { name: 'Few' }).click()
  await expect(wrap.getByRole('columnheader')).toHaveCount(4)
  expect(await wider()).toBe(0)
  await expect(bar).toHaveCount(0)
  await ctx.close()
})

test('a long properties report has pages, says how many rows there are and is sorted by its heads', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Parts list')
  for (let i = 1; i <= 60; i++) {
    const id = await create(`Part ${String(i).padStart(2, '0')}`, parent)
    const properties = [{ key: 'Weight', type: 'number', value: 100 - i }, { key: 'Kind', type: 'select', value: 'Screw' }]
    expect((await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })).ok()).toBe(true)
  }
  const views = JSON.stringify([{ name: 'List', headings: 'Weight, Kind' }, { name: 'Kinds', headings: 'Weight', group: 'Kind', layout: 'table' }, { name: 'Board', group: 'Kind' }])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const rows = report.locator('tr.table-row')
  const footer = report.locator('.report-footer')
  await expect(rows).toHaveCount(50, { timeout: 20_000 })
  await expect(footer).toContainText('1–50 of 60 pages')
  // a few columns fit the page
  expect(await report.locator('.macro-table-wrap').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  // the pencil of a cell is beside its number, not on top of it
  const covered = await rows.first().locator('td[data-num]').evaluate((cell) =>
    cell.querySelector('.cell-edit')!.getBoundingClientRect().right > cell.querySelector('span')!.getBoundingClientRect().left)
  expect(covered).toBe(false)
  await footer.getByRole('button', { name: 'Next page' }).click()
  await expect(rows).toHaveCount(10)
  await expect(rows.first()).toContainText('Part 51')
  await expect(footer).toContainText('51–60 of 60 pages')
  await expect(footer.getByRole('button', { name: 'Next page' })).toBeDisabled()

  // sorted by a head: all rows, not only those on the page, and from the first page on
  const weight = report.getByRole('columnheader', { name: 'Weight' })
  await weight.locator('.sort-head').click()
  await expect(weight).toHaveAttribute('aria-sort', 'ascending')
  await expect(rows.first()).toContainText('Part 60')
  await weight.locator('.sort-head').click()
  await expect(weight).toHaveAttribute('aria-sort', 'descending')
  await expect(rows.first()).toContainText('Part 01')
  await weight.locator('.sort-head').click()
  await expect(weight).not.toHaveAttribute('aria-sort', /./)
  await expect(report.getByRole('columnheader', { name: 'Title' })).toHaveAttribute('aria-sort', 'ascending')
  await report.getByRole('columnheader', { name: 'Title' }).locator('.sort-head').click()
  await expect(rows.first()).toContainText('Part 60')

  // the head stays in view below the page header
  await rows.nth(40).scrollIntoViewIfNeeded()
  await expect(weight).toBeInViewport()

  // the number of rows is remembered; the order isn't
  await footer.getByLabel('Rows per page').selectOption('25')
  await expect(rows).toHaveCount(25)
  await expect(footer.getByRole('button', { name: '3', exact: true })).toBeVisible()
  await page.reload()
  await expect(rows).toHaveCount(25, { timeout: 20_000 })
  await expect(rows.first()).toContainText('Part 01')

  // paper has all rows
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  await expect(rows).toHaveCount(60)
  await expect(footer).toContainText('60 pages')
  await expect(footer).not.toContainText('of 60')
  await page.emulateMedia({ media: 'print' })
  await expect(footer.getByLabel('Rows per page')).toBeHidden()
  await page.emulateMedia({ media: null })
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(rows).toHaveCount(25)

  // a group and a column of a board show the rest on demand
  await report.getByRole('tab', { name: 'Kinds' }).click()
  await expect(rows).toHaveCount(50)
  await expect(footer).toContainText('60 pages')
  await report.getByRole('button', { name: 'Show 10 more' }).click()
  await expect(rows).toHaveCount(60)
  await report.getByRole('tab', { name: 'Board' }).click()
  await expect(report.locator('.props-board-card')).toHaveCount(50)
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')))
  await expect(report.locator('.props-board-card')).toHaveCount(60)
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(report.locator('.props-board-card')).toHaveCount(50)
  await report.getByRole('button', { name: 'Show 10 more' }).click()
  await expect(report.locator('.props-board-card')).toHaveCount(60)

  // a page added to a long group is there, also when it is not among the first ones
  await report.getByRole('tab', { name: 'Kinds' }).click()
  await expect(rows).toHaveCount(50)
  await report.getByRole('button', { name: 'New page' }).first().click()
  await report.getByLabel('Title of the new page').fill('Part 99')
  await report.getByLabel('Title of the new page').press('Enter')
  await expect(rows).toHaveCount(51)
  await expect(rows.last()).toContainText('Part 99')

  // an order set in the settings replaces the reader's own, and a click on a head selects nothing
  await weight.getByText('Weight').click()
  await expect(rows.first()).toContainText('Part 60')
  await expect(page.locator('.ProseMirror-selectednode')).toHaveCount(0)
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Sort' }).click()
  await settings.getByLabel('Sort by').selectOption('Weight')
  await settings.getByLabel('Order').selectOption('Descending')
  await expect(weight).toHaveAttribute('aria-sort', 'descending')
  await expect(rows.first()).toContainText('Part 01')
  await ctx.close()
})

test('a reader searches and filters a properties report, and an editor saves the filter for everyone', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Orders to look through')
  for (let i = 1; i <= 24; i++) {
    const id = await create(i === 7 ? 'Örnek SIPARIŞ' : `Order ${String(i).padStart(2, '0')}`, parent)
    const properties = [
      { key: 'State', type: 'select', value: ['Open', 'Waiting', 'Closed'][i % 3] },
      { key: 'Buyers', type: 'multiselect', value: i % 2 ? 'Ann' : 'Ann, Ben' },
      { key: 'Due', type: 'date', value: `2027-03-${String(i).padStart(2, '0')}` },
      { key: 'Price', type: 'number', value: i * 10 },
      { key: 'Remark', type: 'text', value: i === 5 ? 'call first' : `note ${i}` },
      ...(i <= 4 ? [{ key: 'Place', type: 'text', value: 'North' }] : []),
      { key: 'Helpers', type: 'text', value: i % 4 ? 'Anna' : 'Ann, Zoe' },
      { key: 'Version', type: 'text', value: i % 2 ? '1.1' : '1.10' },
    ]
    expect((await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })).ok()).toBe(true)
  }
  const views = JSON.stringify([{ name: 'List', headings: 'State, Buyers, Due, Price, Remark' }, { name: 'Board', group: 'State' }, { name: 'States', group: 'State', layout: 'table', headings: 'Buyers' }])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const rows = report.locator('tr.table-row')
  const footer = report.locator('.report-footer')
  const filters = report.getByRole('group', { name: 'Filters' })
  const search = report.getByLabel('Search this report')
  await expect(rows).toHaveCount(24, { timeout: 20_000 })

  // when the server didn't look at all pages, that is said even when nothing is found
  const reports = '**/api/reports/properties?*'
  await page.route(reports, async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), complete: false } })
  })
  await page.reload()
  await search.fill('nothing has this')
  await expect(rows).toHaveCount(0)
  await expect(footer).toContainText('only the first 2000 pages were looked at')
  await page.unroute(reports)
  await page.reload()
  await expect(rows).toHaveCount(24, { timeout: 20_000 })

  // all words, in the titles and in the columns, without accents and the case of letters
  await search.fill('siparis ornek')
  await expect(rows).toHaveCount(1)
  await expect(footer).toContainText('1 page · filtered from 24')
  await search.fill('CALL')
  await expect(rows).toHaveText([/Order 05/])
  await search.fill('nothing like this')
  await expect(report).toContainText('No page matches the search and the filters.')
  await search.press('Escape')
  await expect(rows).toHaveCount(24)

  // values with the number of pages that have them, given the other filters
  await filters.getByRole('button', { name: 'State' }).click()
  const states = filters.getByRole('group', { name: 'Filter by State' })
  await expect(states.locator('label')).toHaveText([/Closed.*8/, /Open.*8/, /Waiting.*8/])
  await states.getByLabel('Open').check()
  await expect(rows).toHaveCount(8)
  await states.getByLabel('Waiting').check()
  await expect(rows).toHaveCount(16)
  await expect(filters.getByRole('button', { name: 'State: Open, Waiting' })).toBeVisible()
  await page.keyboard.press('Escape')
  await filters.getByRole('button', { name: 'Buyers' }).click()
  const buyers = filters.getByRole('group', { name: 'Filter by Buyers' })
  await expect(buyers.locator('label')).toHaveText([/Ann.*16/, /Ben.*8/])
  await buyers.getByLabel('Ben').check()
  await expect(rows).toHaveCount(8)
  await page.keyboard.press('Escape')

  // days in a range, and a property without a button of its own
  await filters.getByRole('button', { name: 'Due' }).click()
  await filters.getByLabel('From').fill('2027-03-10')
  await expect(rows).toHaveCount(6)
  await filters.getByLabel('To', { exact: true }).fill('2027-03-16')
  await expect(rows).toHaveCount(3)
  await filters.getByRole('button', { name: 'Clear' }).click()
  await expect(rows).toHaveCount(24)
  await filters.getByRole('button', { name: 'Filter', exact: true }).click()
  await filters.getByRole('button', { name: 'Place' }).click()
  await filters.getByRole('group', { name: 'Filter by Place' }).getByLabel('No value').check()
  await expect(rows).toHaveCount(20)
  await filters.getByRole('button', { name: 'Clear' }).click()
  // numbers with a comma or a point, as in the properties themselves
  await filters.getByRole('button', { name: 'Filter', exact: true }).click()
  await filters.getByRole('button', { name: 'Price' }).click()
  await filters.getByLabel('At least').pressSequentially('100,5')
  await expect(rows).toHaveCount(14)
  await filters.getByLabel('At most').pressSequentially('120.5')
  await expect(rows).toHaveCount(2)
  await filters.getByRole('button', { name: 'Clear' }).click()

  // remembered for this reader and this view; nobody else sees it
  await filters.getByRole('button', { name: 'State' }).click()
  await states.getByLabel('Closed').check()
  await page.reload()
  await expect(rows).toHaveCount(8, { timeout: 20_000 })
  await page.getByRole('button', { name: 'Done editing' }).click()
  await expect(rows).toHaveCount(8)
  await expect(filters.getByRole('button', { name: 'Save for everyone' })).toHaveCount(0)
  await report.getByRole('tab', { name: 'States' }).click()
  await expect(rows).toHaveCount(24)
  // only the groups with a page are left
  await search.fill('order 02')
  await expect(report.locator('.table-group')).toHaveCount(1)
  // a board keeps its columns, to move cards to
  await report.getByRole('tab', { name: 'Board' }).click()
  await expect(search).toHaveValue('')
  await expect(report.locator('.props-board-card')).toHaveCount(24)
  await search.fill('order 02')
  await expect(report.locator('.props-board-card')).toHaveCount(1)
  await expect(report.locator('.props-board-col')).toHaveCount(3)
  await search.fill('nothing like this')
  await expect(report.locator('.props-board-card')).toHaveCount(0)
  await expect(report.locator('.props-board-col')).toHaveCount(3)
  const other = await browser.newContext({ storageState: ownerState })
  const second = await other.newPage()
  await second.goto(`/pages/${parent}`)
  await expect(second.locator('tr.table-row')).toHaveCount(24, { timeout: 20_000 })

  // an editor makes it the filter of the view
  await report.getByRole('tab', { name: 'List' }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click()
  await expect(rows).toHaveCount(8)
  await filters.getByRole('button', { name: /^State: Closed/ }).click()
  await states.getByLabel('Open').check()
  await page.keyboard.press('Escape')
  await expect(rows).toHaveCount(16)
  // a page added here is there, even if the filter does not fit it
  await report.getByRole('button', { name: 'New page' }).click()
  await report.getByLabel('Title of the new page').fill('Order 99')
  await report.getByLabel('Title of the new page').press('Enter')
  await expect(rows).toHaveCount(17)
  await expect(page.locator('.ProseMirror-selectednode')).toHaveCount(0)
  await filters.getByRole('button', { name: 'Save for everyone' }).click()
  await expect(rows).toHaveCount(16)
  await expect(filters.getByRole('button', { name: 'Clear' })).toHaveCount(0)
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content), { timeout: 20_000 }).toContain('State = Closed | Open')
  await second.reload()
  await expect(second.locator('tr.table-row')).toHaveCount(16, { timeout: 20_000 })
  await other.close()

  // the filters stay when the view gets another name
  await filters.getByRole('button', { name: 'Filter', exact: true }).click()
  await filters.getByRole('button', { name: 'Version' }).click()
  await filters.getByRole('group', { name: 'Filter by Version' }).getByText('1.1', { exact: true }).click()
  await expect(rows).toHaveCount(8)
  await report.getByRole('button', { name: 'View settings' }).click()
  await report.getByLabel('Name of the view').fill('Orders')
  await report.getByLabel('Name of the view').press('Enter')
  await page.keyboard.press('Escape')
  await expect(report.getByRole('tab', { name: 'Orders' })).toBeVisible()
  await expect(rows).toHaveCount(8)
  // conditions compare numbers as numbers, so this one would show the pages with 1.10 too
  await filters.getByRole('button', { name: 'Save for everyone' }).click()
  await expect(page.getByText('This filter can’t be saved')).toBeVisible()
  await expect(rows).toHaveCount(8)
  await filters.getByRole('button', { name: 'Clear' }).click()

  // a name in a text is not a part of another name
  await filters.getByRole('button', { name: 'Filter', exact: true }).click()
  await filters.getByRole('button', { name: 'Helpers' }).click()
  await filters.getByRole('group', { name: 'Filter by Helpers' }).getByText('Ann', { exact: true }).click()
  await expect(rows).toHaveCount(4)
  await filters.getByRole('button', { name: 'Save for everyone' }).click()
  await expect(filters.getByRole('button', { name: 'Clear' })).toHaveCount(0)
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content), { timeout: 20_000 }).toContain('Helpers = Ann')
  await ctx.close()
})

test('the columns of a properties report are sorted, moved, hidden and made wider, by a reader or for everyone', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Tools to arrange')
  for (let i = 1; i <= 12; i++) {
    const id = await create(`Tool ${String(i).padStart(2, '0')}`, parent)
    const properties = [{ key: 'Kind', type: 'select', value: i % 2 ? 'Saw' : 'Drill' }, { key: 'Price', type: 'number', value: 100 - i }, { key: 'Shelf', type: 'text', value: `A${i}` }]
    expect((await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })).ok()).toBe(true)
  }
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', headings: 'Kind, Price, Shelf' } } }] } } })
  const saved = async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content)

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const rows = report.locator('tr.table-row')
  const heads = report.getByRole('columnheader')
  const names = () => heads.locator('.sort-head').evaluateAll((all) => all.map((h) => h.getAttribute('aria-label')))
  const head = (name: string) => heads.filter({ has: page.getByRole('button', { name, exact: true }) })
  const menu = async (name: string, item: string) => {
    await head(name).hover()
    await head(name).getByRole('button', { name: `Column “${name}”` }).click()
    await page.getByRole('group', { name: `Column “${name}”` }).getByRole('button', { name: item }).click()
  }
  const drag = async (name: string, by: number) => {
    const box = (await head(name).getByRole('separator').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + by, box.y + box.height / 2, { steps: 4 })
    await page.mouse.up()
  }
  const width = async (name: string) => Math.round((await head(name).boundingBox())!.width)
  await expect(rows).toHaveCount(12, { timeout: 20_000 })
  await page.getByRole('button', { name: 'Done editing' }).click()

  // the arrow keys pass what the first column can't do
  await head('Kind').getByRole('button', { name: 'Column “Kind”' }).focus()
  await page.keyboard.press('Enter')
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('button', { name: 'Move to the right' })).toBeFocused()
  await page.keyboard.press('Escape')

  // by several columns
  await head('Kind').getByRole('button', { name: 'Kind', exact: true }).click()
  await expect(rows.first()).toContainText('Tool 02')
  await head('Price').getByRole('button', { name: 'Price', exact: true }).click({ modifiers: ['Shift'] })
  await expect(rows.first()).toContainText('Tool 12')
  await expect(head('Kind')).toHaveAttribute('aria-sort', 'ascending')
  await expect(head('Price')).toHaveAttribute('aria-sort', 'ascending')
  await expect(rows.nth(6)).toContainText('Tool 11')
  await menu('Price', 'Sort descending')
  await expect(rows.first()).toContainText('Tool 01')
  await expect(head('Kind')).not.toHaveAttribute('aria-sort', /./)

  // a reader's columns are their own, and remembered
  await menu('Shelf', 'Move to the left')
  expect(await names()).toEqual(['Title', 'Kind', 'Shelf', 'Price'])
  await menu('Kind', 'Hide this column')
  expect(await names()).toEqual(['Title', 'Shelf', 'Price'])
  const before = { title: await width('Title'), shelf: await width('Shelf') }
  await drag('Title', 60)
  expect(Math.abs((await width('Title')) - before.title - 60)).toBeLessThanOrEqual(2)
  expect(Math.abs((await width('Shelf')) - before.shelf)).toBeLessThanOrEqual(2)
  // the last column makes room for it
  expect(await report.locator('.macro-table-wrap').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  const now = await width('Title')
  await page.reload()
  await expect(rows).toHaveCount(12, { timeout: 20_000 })
  await page.getByRole('button', { name: 'Done editing' }).click()
  await expect.poll(names).toEqual(['Title', 'Shelf', 'Price'])
  expect(Math.abs((await width('Title')) - now)).toBeLessThanOrEqual(2)
  expect(await saved()).not.toContain('widths')
  await report.getByRole('button', { name: 'Columns', exact: true }).click()
  await report.getByRole('button', { name: 'Show “Kind”' }).click()
  await expect.poll(names).toEqual(['Title', 'Shelf', 'Price', 'Kind'])
  await report.getByRole('button', { name: 'Show “Kind”' }).click()
  await report.getByRole('button', { name: 'Show all' }).click()
  await expect.poll(names).toEqual(['Title', 'Shelf', 'Price', 'Kind'])
  await report.getByRole('button', { name: 'Columns as in the view' }).click()
  await expect.poll(names).toEqual(['Title', 'Kind', 'Price', 'Shelf'])
  await page.keyboard.press('Escape')

  // while the page is edited, it is for everyone
  await page.getByRole('button', { name: 'Edit', exact: true }).first().click()
  await head('Shelf').locator('.sort-head').dragTo(head('Kind'))
  await expect.poll(names).toEqual(['Title', 'Shelf', 'Kind', 'Price'])
  await head('Shelf').getByRole('separator').focus()
  const shelf = await width('Shelf')
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => width('Shelf')).toBe(shelf + 16)
  await head('Kind').getByRole('button', { name: 'Kind', exact: true }).click()
  await head('Kind').getByRole('button', { name: 'Kind', exact: true }).click()
  await head('Price').getByRole('button', { name: 'Price', exact: true }).click({ modifiers: ['Shift'] })
  await menu('Price', 'Save this order for everyone')
  await expect(rows.first()).toContainText('Tool 11')
  await expect(head('Price')).toHaveAttribute('aria-sort', 'ascending')
  await expect(page.locator('.ProseMirror-selectednode')).toHaveCount(0)
  await expect.poll(saved, { timeout: 20_000 }).toContain('"sortBy":"Kind, Price"')
  expect(await saved()).toContain('"reverseSort":"true, false"')
  expect(await saved()).toContain('"headings":"Shelf, Kind, Price"')
  expect(await saved()).toMatch(/"widths":"[^"]*shelf:\d+/)
  await report.getByRole('button', { name: 'Columns', exact: true }).click()
  await report.getByRole('button', { name: 'Show “Shelf”' }).click()
  await expect.poll(names).toEqual(['Title', 'Kind', 'Price'])
  await page.keyboard.press('Escape')
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Sort' }).click()
  await expect(settings.getByLabel('Sort by')).toHaveValue('Kind')
  await settings.getByLabel('Then by').first().selectOption('')
  await expect(head('Price')).not.toHaveAttribute('aria-sort', /./)

  // a name with a comma stays one column
  const list = await create('Tools with a cost')
  const tool = await create('Tool 13', list)
  await ctx.request.put(`/api/pages/${tool}/properties`, { headers, data: { properties: [{ key: 'Kind', type: 'text', value: 'Saw' }, { key: 'Cost, net', type: 'number', value: 7 }, { key: 'Off %', type: 'number', value: 5 }] } })
  await ctx.request.put(`/api/pages/${list}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self' } } }] } } })
  await page.goto(`/pages/${list}`)
  await expect(rows).toHaveCount(1, { timeout: 20_000 })
  await menu('Cost, net', 'Move to the left')
  await expect.poll(names).toEqual(['Title', 'Cost, net', 'Kind', 'Off %'])
  await expect(rows.first().locator('td').nth(1)).toHaveText('7')
  await head('Off %').locator('.sort-head').click()
  await head('Cost, net').locator('.sort-head').click({ modifiers: ['Shift'] })
  await menu('Cost, net', 'Save this order for everyone')
  await expect(head('Cost, net')).toHaveAttribute('aria-sort', 'ascending')
  await expect(head('Off %')).toHaveAttribute('aria-sort', 'ascending')
  await ctx.close()
})

test('a properties report has totals below its columns, and its rows can be downloaded as CSV', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, locale: 'en-US' })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Orders to add up')
  for (let i = 1; i <= 12; i++) {
    const id = await create(i === 1 ? '=1+1, "odd"' : `Order ${String(i).padStart(2, '0')}`, parent)
    const properties = [{ key: 'State', type: 'select', value: i % 3 ? 'Open' : 'Paid' }, { key: 'Cost', type: 'number', value: i === 12 ? null : i + 0.1 }, { key: 'Due', type: 'date', value: `2027-03-${String(i).padStart(2, '0')}` }]
    expect((await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })).ok()).toBe(true)
  }
  const put = (params: object) => ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', headings: 'State, Cost, Due', pageSize: '10', ...params } } }] } } })
  await put({})
  const saved = async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content)

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const rows = report.locator('tr.table-row')
  const total = report.locator('tfoot td')
  const calculate = async (name: string, what: string) => {
    const head = report.getByRole('columnheader').filter({ has: page.getByRole('button', { name, exact: true }) })
    await head.hover()
    await head.getByRole('button', { name: `Column “${name}”` }).click()
    const menu = page.getByRole('group', { name: `Column “${name}”` })
    await menu.getByRole('button', { name: 'Calculate…' }).click()
    await menu.getByRole('button', { name: what, exact: true }).click()
  }
  await expect(rows).toHaveCount(10, { timeout: 20_000 })
  await expect(total).toHaveCount(0)

  // while the page is edited, for everyone
  await calculate('Cost', 'Sum')
  await expect(total.nth(2)).toHaveText('Sum 67.1')
  await expect.poll(saved, { timeout: 20_000 }).toContain('"totals":"cost:sum"')

  // a reader's own, of all rows and not only those on this page of the table
  await page.getByRole('button', { name: 'Done editing' }).click()
  await calculate('Cost', 'Empty')
  await expect(total.nth(2)).toHaveText('Empty 1')
  await calculate('Cost', 'Average')
  await expect(total.nth(2)).toHaveText('Average 6.1')
  await calculate('Due', 'Latest')
  await expect(total.nth(3)).toHaveText('Latest Mar 12, 2027')
  await calculate('State', 'Different values')
  await expect(total.nth(1)).toHaveText('Different values 2')
  expect(await saved()).toContain('"totals":"cost:sum"')

  // of what the search leaves
  const search = report.getByRole('textbox', { name: 'Search this report' })
  await search.fill('Paid')
  await expect(rows).toHaveCount(4)
  await expect(total.nth(1)).toHaveText('Different values 1')
  await calculate('Cost', 'Sum')
  await expect(total.nth(2)).toHaveText('Sum 18.3')
  const csv = async () => {
    const [file] = await Promise.all([page.waitForEvent('download'), report.getByRole('button', { name: 'Download the table as CSV' }).click()])
    expect(file.suggestedFilename()).toMatch(/^Orders to add up.*\.csv$/)
    return readFileSync(await file.path(), 'utf8')
  }
  expect((await csv()).split('\r\n')).toEqual(['\ufeffTitle,State,Cost,Due', 'Order 03,Paid,3.1,2027-03-03', 'Order 06,Paid,6.1,2027-03-06', 'Order 09,Paid,9.1,2027-03-09', 'Order 12,Paid,,2027-03-12', ''])
  await search.fill('')
  await expect(rows).toHaveCount(10)
  await expect(total.nth(2)).toHaveText('Sum 67.1')
  const all = await csv()
  expect(all.trim().split('\r\n')).toHaveLength(13)
  // a spreadsheet doesn't run it
  expect(all).toContain(`"'=1+1, ""odd"""`)

  // not for those who may not export
  await page.route('**/api/features', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...(await response.json()), exports: false } })
  })
  await page.reload()
  await expect(report.getByRole('button', { name: 'Columns', exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(report.getByRole('button', { name: 'Download the table as CSV' })).toHaveCount(0)
  await page.unroute('**/api/features')

  // remembered for the reader
  await page.reload()
  await page.getByRole('button', { name: 'Done editing' }).click()
  await expect(total.nth(3)).toHaveText('Latest Mar 12, 2027', { timeout: 20_000 })

  // each group has its own
  await put({ group: 'State', layout: 'table', totals: 'cost:sum' })
  await page.reload()
  await expect(report.locator('tbody .table-total')).toHaveCount(2, { timeout: 20_000 })
  await expect(report.locator('tbody .table-total').filter({ hasText: '18.3' })).toHaveCount(1)
  await expect(report.locator('tfoot')).toContainText('Sum 67.1')
  await ctx.close()

  // numbers in the file are as spreadsheets of the reader's country write them
  for (const [locale, line] of [['de-DE', 'Paid;3,1;2027-03-03'], ['de-CH', 'Paid;3.1;2027-03-03'], ['en-US', 'Paid,3.1,2027-03-03']]) {
    const other = await browser.newContext({ storageState: ownerState, locale })
    const theirs = await other.newPage()
    await theirs.goto(`/pages/${parent}`)
    const [file] = await Promise.all([theirs.waitForEvent('download', { timeout: 20_000 }), theirs.locator('[data-macro="detailssummary"]').getByRole('button', { name: 'CSV' }).click()])
    expect(readFileSync(await file.path(), 'utf8')).toContain(line)
    await other.close()
  }
})

test('a properties report gets new rows and columns, a row also where another page includes it', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })).json()).id as string
  const props = async (id: string) => Object.fromEntries((await (await ctx.request.get(`/api/pages/${id}`)).json()).properties.map((p: { key: string; type: string; value: unknown }) => [p.key, [p.type, p.value]]))
  const put = (id: string, properties: object[]) => ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })
  const report = (params: object) => ({ headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params } }] } } })
  const parent = await create('Repairs')
  const bridge = await create('Bridge north')
  const mill = await create('Old mill')
  for (const [title, state, site] of [['Paint rail', 'Open', bridge], ['Fix lamp', 'Open', mill], ['New sign', 'Done', bridge]]) {
    await put(await create(title, parent), [{ key: 'State', type: 'select', value: state }, { key: 'Site', type: 'page', value: site }])
  }
  await ctx.request.put(`/api/pages/${parent}/content`, report({
    parent: '@self',
    views: JSON.stringify([{ name: 'By site', headings: 'State', where: 'State = Open; Site != ', group: 'Site', layout: 'table' }, { name: 'All', headings: 'State, Site' }, { name: 'Late', headings: 'State', where: 'Late = 3; Warden = Olivia Owner' }, { name: 'Open', headings: 'Site', where: 'State = Open | Waiting', group: 'State', groupValues: 'Done, Open', layout: 'table' }]),
  }))
  const me = (await (await ctx.request.get('/api/me')).json()).user.id as string
  await put(await create('Fire drill'), [{ key: 'Late', type: 'number', value: 1 }, { key: 'Warden', type: 'user', value: me }])
  const overview = await create('Overview of repairs')
  await ctx.request.put(`/api/pages/${overview}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'include', attrs: { pageId: parent, title: 'Repairs' } }] } } })
  const box = page.locator('[data-macro="detailssummary"]')
  const rows = box.locator('tr.table-row')
  const title = box.getByLabel('Title of the new page')
  const found = async (name: string) => (await (await ctx.request.get(`/api/reports/properties?parent=${parent}`)).json()).rows.find((r: { page: { title: string } }) => r.page.title === name).page.id as string

  // on the page that includes the report: the row gets the linked page of its group, and the state of the view
  await page.goto(`/pages/${overview}`)
  await expect(rows).toHaveCount(2, { timeout: 20_000 })
  await expect(box.getByRole('button', { name: 'New column' })).toHaveCount(0)
  const site = box.locator('tbody').filter({ has: page.getByRole('button', { name: 'Old mill', exact: true }) })
  await site.getByRole('button', { name: 'New page' }).click()
  await title.fill('Oil the wheel')
  await title.press('Enter')
  await expect(site.locator('tr.table-row')).toHaveCount(2)
  expect(await props(await found('Oil the wheel'))).toEqual({ Site: ['page', mill], State: ['select', 'Open'] })
  // above the report, with the group to choose
  await box.getByRole('button', { name: 'New', exact: true }).click()
  await title.fill('Clean steps')
  await box.getByLabel('Group').selectOption('Bridge north')
  await box.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(rows).toHaveCount(4)
  expect(await props(await found('Clean steps'))).toEqual({ Site: ['page', bridge], State: ['select', 'Open'] })
  // the view shows no pages without a site, so that isn't offered
  await box.getByRole('button', { name: 'New', exact: true }).click()
  await expect(box.getByLabel('Group').getByRole('option')).toHaveText(['Bridge north', 'Old mill'])
  await page.keyboard.press('Escape')
  // no page is late yet: what the filter asks for has the type it has on other pages. A person can't be
  // found by name, and the message says that the page isn't here
  await box.getByRole('tab', { name: 'Late' }).click()
  await expect(rows).toHaveCount(0)
  await box.getByRole('button', { name: 'New', exact: true }).click()
  await title.fill('Lost and found')
  await title.press('Enter')
  await expect(page.getByText('“Lost and found” was added, but the filter of this view leaves it out.')).toBeVisible()
  const lost = (await (await ctx.request.get(`/api/spaces/PRODUCT/tree`)).json()).nodes.find((n: { title: string }) => n.title === 'Lost and found').id as string
  expect(await props(lost)).toEqual({ Late: ['number', 3], Warden: ['user', null], State: ['select', null] })
  // grouped by what the filter asks for: the first group, not a page without a value
  await box.getByRole('tab', { name: 'Open' }).click()
  await expect(rows).toHaveCount(4)
  await box.getByRole('button', { name: 'New', exact: true }).click()
  await title.fill('Sweep path')
  await title.press('Enter')
  await expect(rows).toHaveCount(5)
  expect((await props(await found('Sweep path'))).State).toEqual(['select', 'Open'])

  // a column, while the page of the report is edited
  await page.goto(`/pages/${parent}`)
  await box.getByRole('tab', { name: 'All' }).click()
  await expect(rows).toHaveCount(7, { timeout: 20_000 })
  await box.getByRole('button', { name: 'New column', exact: true }).click()
  const form = page.getByRole('group', { name: 'New column' })
  await expect(form.getByLabel('Name of the new column')).toBeFocused()
  await page.keyboard.type('state')
  await expect(form).toContainText('This table already has a column with that name.')
  await expect(form.getByRole('button', { name: 'Add' })).toBeDisabled()
  await form.getByLabel('Name of the new column').fill('Cost, net')
  await form.getByLabel('Property type').selectOption('number')
  await form.getByRole('button', { name: 'Add' }).click()
  await expect(form).toHaveCount(0)
  const heads = box.locator('thead th[aria-label]')
  await expect(heads).toHaveCount(4)
  await expect(heads.last()).toHaveAttribute('aria-label', 'Cost, net')
  // it has its type in the other rows
  const cell = rows.filter({ hasText: 'New sign' }).locator('td').nth(3)
  await cell.click()
  await page.getByRole('dialog').getByLabel('Value').fill('12.5')
  await page.getByRole('dialog').getByLabel('Value').press('Enter')
  await expect(cell).toHaveText('12.5')
  expect((await props(await found('New sign')))['Cost, net']).toEqual(['number', 12.5])
  // from the list of columns: one that pages have already comes with its type
  await box.getByRole('button', { name: 'Columns' }).click()
  await box.getByRole('button', { name: 'New column…' }).click()
  await box.getByLabel('Name of the new column').fill('Due')
  await box.getByLabel('Property type').selectOption('date')
  await box.getByLabel('Name of the new column').press('Enter')
  await expect(heads).toHaveCount(5)
  await page.keyboard.press('Escape')
  await expect.poll(async () => JSON.stringify((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content), { timeout: 20_000 }).toContain('State, Site, Cost%2C net, Due')

  // a new row starts with all columns, and others see them
  await page.getByRole('button', { name: 'Done editing' }).click()
  await expect(box.getByRole('button', { name: 'New column' })).toHaveCount(0)
  await box.getByRole('button', { name: 'New page' }).click()
  await title.fill('Grease hinges')
  await title.press('Enter')
  await expect(rows).toHaveCount(8)
  expect(await props(await found('Grease hinges'))).toEqual({ State: ['select', null], Site: ['page', null], 'Cost, net': ['number', null], Due: ['date', null] })
  await ctx.close()

  // who can't edit the page gets neither
  const reader = await browser.newContext()
  const other = await reader.newPage()
  await other.goto(`/pages/${parent}`)
  await expect(other.getByRole('button', { name: 'New', exact: true })).toHaveCount(0)
  await expect(other.getByRole('button', { name: 'New page' })).toHaveCount(0)
  await reader.close()
})

test('a column of a properties report gets another name, and rows are duplicated and deleted in the table', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })).json()).id as string
  const parent = await create('Tool shed')
  for (const [title, state, cost] of [['Axe', 'Good', 20], ['Broom', 'Worn', 5], ['Drill', 'Gone', 90]]) {
    const id = await create(title as string, parent)
    await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'State', type: 'select', value: state }, { key: 'Cost', type: 'number', value: cost }] } })
  }
  const views = [
    { name: 'Here', headings: 'State, Cost', where: 'State != Gone', sortBy: 'State', widths: '@title:200, state:150', totals: 'state:count' },
    { name: 'Board', headings: 'Cost', group: 'State' },
  ]
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views: JSON.stringify(views) } } }] } } })
  const saved = async () => JSON.parse((await (await ctx.request.get(`/api/pages/${parent}`)).json()).content.content[0].attrs.params.views)
  const rows = async () => (await (await ctx.request.get(`/api/reports/properties?parent=${parent}&sort=title`)).json()).rows as { page: { title: string }; properties: Record<string, string> }[]
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const lines = report.locator('tr.table-row')
  await expect(lines).toHaveCount(2, { timeout: 20_000 })

  // on all pages, also the one that the filter leaves out, and in all views
  const menu = (name: string) => report.getByRole('button', { name: `Column “${name}”` })
  await menu('State').click({ force: true })
  await page.getByRole('button', { name: 'Rename…' }).click()
  const name = page.getByLabel('New name of “State”')
  await expect(name).toBeFocused()
  const form = page.getByRole('group', { name: 'Column “State”' })
  await expect(form).toContainText('Pages that change: 3')
  await name.fill('cost')
  await expect(form).toContainText('The pages already have a property with that name.')
  await name.fill('A = B')
  await expect(form).toContainText('The name can’t have one of these')
  await expect(form.getByRole('button', { name: 'Rename' })).toBeDisabled()
  await name.fill('Shape, now')
  await name.press('Enter')
  await expect(page.getByText('Pages changed: 3')).toBeVisible()
  await expect(report.getByRole('button', { name: 'Column “Shape, now”' })).toBeFocused()
  await expect(report.locator('thead th[aria-label]').nth(1)).toHaveAttribute('aria-label', 'Shape, now')
  await expect(lines).toHaveCount(2)
  expect((await rows()).map((r) => r.properties['Shape, now'])).toEqual(['Good', 'Worn', 'Gone'])
  await expect.poll(saved, { timeout: 20_000 }).toEqual([
    { name: 'Here', headings: 'Shape%2C now, Cost', where: 'Shape, now != Gone', sortBy: 'Shape%2C now', widths: '@title:200, shape%2C now:150', totals: 'shape%2C now:count' },
    { name: 'Board', headings: 'Cost', group: 'Shape, now' },
  ])

  // the page of a row, without editing this one
  await page.getByRole('button', { name: 'Done editing' }).click()
  await menu('Cost').click({ force: true })
  await expect(page.getByRole('button', { name: 'Hide this column' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Rename…' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const more = report.getByRole('button', { name: 'More for “Axe”', exact: true })
  // beside the preview button, not over it, and not in the way of the next cell while it is hidden
  await page.mouse.move(0, 0)
  await expect(more).toHaveCSS('pointer-events', 'none')
  await more.locator('xpath=..').hover()
  await expect(more).toHaveCSS('pointer-events', 'auto')
  await more.click()
  await page.keyboard.press('Escape')
  await more.click({ force: true })
  await page.getByRole('button', { name: 'Duplicate' }).click()
  await expect(page.getByText('“Copy of Axe” was added.')).toBeVisible()
  await expect(lines).toHaveCount(3)
  expect((await rows()).find((r) => r.page.title === 'Copy of Axe')?.properties).toEqual({ 'Shape, now': 'Good', Cost: '20' })
  page.once('dialog', (d) => void d.dismiss())
  await more.click({ force: true })
  await page.getByRole('button', { name: 'Move to trash' }).click()
  await expect(more).toBeFocused()
  await expect(lines).toHaveCount(3)
  page.once('dialog', (d) => { expect(d.message()).toContain('Move “Axe”'); void d.accept() })
  await more.click({ force: true })
  await page.getByRole('button', { name: 'Move to trash' }).click()
  await expect(lines).toHaveCount(2)
  await expect(page.getByText('Moved to trash')).toBeVisible()
  expect((await rows()).map((r) => r.page.title)).toEqual(['Broom', 'Copy of Axe', 'Drill'])
  await ctx.close()
  const owner2 = await browser.newContext({ storageState: ownerState })

  // a view without chosen columns, on a page that includes the report
  const plain = await owner2.newPage()
  await owner2.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self' } } }] } } })
  await plain.goto(`/pages/${parent}`)
  await plain.getByRole('button', { name: 'Column “Cost”' }).click({ force: true })
  await plain.getByRole('button', { name: 'Rename…' }).click()
  await plain.getByLabel('New name of “Cost”').fill('Price')
  await expect(plain.getByText('Pages that change: 3')).toBeVisible()
  await plain.keyboard.press('Enter')
  await expect(plain.getByRole('button', { name: 'Column “Price”' })).toBeFocused()
  // the page that is open goes to the trash: its space is shown
  const host = (await (await owner2.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title: 'Garden hut', parentId: parent, markdown: 'Hut' } })).json()).id as string
  await owner2.request.put(`/api/pages/${host}/properties`, { headers, data: { properties: [{ key: 'Price', type: 'number', value: 1 }] } })
  await owner2.request.put(`/api/pages/${host}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'include', attrs: { pageId: parent, title: 'Tool shed', nopanel: true } }] } } })
  await plain.goto(`/pages/${host}`)
  plain.on('dialog', (d) => void d.accept())
  await plain.getByRole('button', { name: 'More for “Drill”' }).click({ force: true })
  await plain.getByRole('button', { name: 'Move to trash' }).click()
  await expect(plain.getByRole('button', { name: 'More for “Drill”' })).toHaveCount(0)
  await expect(plain.getByRole('button', { name: 'More for “Garden hut”' })).toHaveCount(1)
  await plain.getByRole('button', { name: 'More for “Garden hut”' }).click({ force: true })
  await plain.getByRole('button', { name: 'Move to trash' }).click()
  await expect(plain.getByRole('heading', { name: 'Garden hut' })).toHaveCount(0)
  await expect(plain).toHaveURL(/PRODUCT/)
  await owner2.close()

  // readers have no menu
  const reader = await browser.newContext()
  const other = await reader.newPage()
  await other.goto(`/pages/${parent}`)
  await expect(other.locator('.row-menu-btn')).toHaveCount(0)
  await reader.close()
})

test('a multi-select property takes several labels, and a board shows the page in the column of each', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const board = await create('Who does what')
  const review = await create('Design review', board)
  const kickoff = await create('Kickoff', board)
  await ctx.request.put(`/api/pages/${review}/properties`, { headers, data: { properties: [{ key: 'Crew', type: 'multiselect', value: ['Ann', 'Ben'] }] } })
  await ctx.request.put(`/api/pages/${board}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', group: 'Crew' } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${kickoff}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Add property').click()
  await page.getByLabel('Property name').fill('Crew')
  await expect(page.getByLabel('Property type')).toHaveValue('multiselect')
  const props = page.getByRole('table', { name: 'Page properties' })
  const value = props.getByLabel('Value')
  await value.fill('Cyd')
  await value.press('Enter')
  await value.pressSequentially('Ben,')
  // one used before, picked with a part of it typed
  await value.fill('an')
  await props.getByRole('button', { name: 'Ann', exact: true }).click()
  await expect(value).toHaveValue('')
  await expect(value).toBeFocused()
  // the labels are in the box with the input, those to pick from are below it
  const box = props.locator('.prop-labels')
  await expect(box.getByLabel('Value')).toBeVisible()
  await expect(box.locator('.prop-chip')).toHaveText(['Cyd', 'Ben', 'Ann'])
  await props.getByRole('button', { name: 'Remove Ann' }).click()
  // a label still in the input is saved too
  await value.fill('Dee')
  await props.getByRole('button', { name: 'Save' }).click()
  await expect(value).toHaveCount(0)
  await expect(props.locator('.prop-chip')).toHaveText(['Cyd', 'Ben', 'Dee'])
  const crew = async () => (await (await ctx.request.get(`/api/pages/${kickoff}/properties`)).json()).properties[0]
  expect(await crew()).toMatchObject({ type: 'multiselect', value: ['Cyd', 'Ben', 'Dee'] })

  await page.goto(`/pages/${board}`)
  const column = (name: string) => page.getByRole('region', { name, exact: true })
  await expect(column('Ben')).toContainText('Kickoff', { timeout: 20_000 })
  await expect(column('Ben')).toContainText('Design review')
  await expect(column('Cyd')).toContainText('Kickoff')
  // moving a card changes the label of that column only
  await column('Cyd').getByLabel('Move “Kickoff” to').selectOption('Ann')
  await expect(column('Ann')).toContainText('Kickoff')
  await expect.poll(crew).toMatchObject({ type: 'multiselect', value: ['Ben', 'Dee', 'Ann'] })
  await ctx.close()
})

test('a value is changed with a click on it, and a property is only removed after a question', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title: 'Click to change', markdown: 'x' } })
  const id = (await r.json()).id as string
  const other = (await (await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title: 'Click to compare', markdown: 'x' } })).json()).id as string
  await ctx.request.put(`/api/pages/${other}/properties`, { headers, data: { properties: [{ key: 'Phase', type: 'select', value: 'Review' }, { key: 'Team', type: 'multiselect', value: ['Ann', 'Ben'] }, { key: 'See', type: 'page', value: id }] } })
  await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [
    { key: 'Phase', type: 'select', value: 'Plan' }, { key: 'Team', type: 'multiselect', value: ['Ann'] }, { key: 'Site', type: 'url', value: 'https://example.com/' }, { key: 'Notes', type: 'text', value: null }, { key: 'Due', type: 'date', value: '2026-09-30' },
  ] } })
  const saved = async () => Object.fromEntries((await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties.map((p: { key: string; value: unknown }) => [p.key, p.value]))
  const page = await ctx.newPage()
  await page.goto(`/pages/${id}`)
  const props = page.getByRole('table', { name: 'Page properties' })
  const value = (key: string) => props.getByRole('row').filter({ has: page.getByRole('rowheader', { name: key }) }).getByRole('cell')
  const editor = page.locator('.cell-editor')

  // a select: one click opens the values, one picks and saves
  await value('Phase').getByText('Plan').click()
  await editor.getByRole('button', { name: 'Review' }).click()
  await expect(editor).toHaveCount(0)
  await expect(value('Phase')).toContainText('Review')
  await expect(props.getByRole('button', { name: 'Change Phase' })).toBeFocused()
  // several labels: a click elsewhere saves
  await value('Team').getByText('Ann').click()
  await editor.getByRole('button', { name: 'Ben' }).click()
  await page.getByPlaceholder('Untitled').click()
  await expect(value('Team').locator('.prop-chip')).toHaveText(['Ann', 'Ben'])
  // with the keyboard, and Escape leaves it as it was
  await props.getByRole('button', { name: 'Change Notes' }).press('Enter')
  await editor.getByRole('textbox').fill('First')
  await page.keyboard.press('Enter')
  await expect(value('Notes')).toContainText('First')
  await value('Notes').click()
  await editor.getByRole('textbox').fill('Second')
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  await expect(value('Notes')).toContainText('First')
  // a date: the click opens the calendar too
  await page.evaluate(() => {
    const w = window as unknown as { pickers: number }
    w.pickers = 0
    HTMLInputElement.prototype.showPicker = () => { w.pickers++ }
  })
  await value('Due').getByText('Sep 30, 2026').click()
  await expect(editor.getByLabel('Value')).toBeFocused()
  expect(await page.evaluate(() => (window as unknown as { pickers: number }).pickers)).toBe(1)
  await editor.getByLabel('Value').fill('2026-10-05')
  await page.keyboard.press('Enter')
  await expect(value('Due')).toContainText('Oct 5, 2026')
  // a link in a value is still a link
  const opened = page.waitForEvent('popup')
  await value('Site').getByRole('link').click()
  await (await opened).close()
  await expect(editor).toHaveCount(0)
  expect(await saved()).toEqual({ Phase: 'Review', Team: ['Ann', 'Ben'], Site: 'https://example.com/', Notes: 'First', Due: '2026-10-05' })

  // removing is in the menu of the name, and asks first
  const remove = async () => {
    await props.getByRole('button', { name: 'Team', exact: true }).click()
    await props.getByRole('button', { name: 'Remove from this page…' }).click()
  }
  page.once('dialog', (d) => { expect(d.message()).toContain('Team'); void d.dismiss() })
  await remove()
  await expect(value('Team')).toContainText('Ben')
  expect(await saved()).toHaveProperty('Team')
  page.once('dialog', (d) => void d.accept())
  await remove()
  await expect(props.getByRole('row')).toHaveCount(4)
  expect(await saved()).not.toHaveProperty('Team')
  // rename it there too
  await props.getByRole('button', { name: 'Phase', exact: true }).click()
  await props.getByRole('button', { name: 'Edit name and type' }).click()
  await expect(props.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0)
  await page.getByLabel('Property name').fill('Stage of work')
  await props.getByRole('button', { name: 'Save' }).click()
  await expect(value('Stage of work')).toContainText('Review')

  // on to the next value while the first is still being saved: both are kept
  await page.route('**/api/pages/*/properties', async (route) => {
    if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 700))
    await route.continue()
  })
  await value('Notes').click()
  await editor.getByRole('textbox').fill('Third')
  await value('Due').click()
  await editor.getByLabel('Value').fill('2026-11-02')
  await expect(value('Notes')).toContainText('Third')
  await expect(editor.getByLabel('Value')).toHaveValue('2026-11-02')
  await expect(editor.getByLabel('Value')).toBeFocused()
  // a type changed by somebody else in the meantime stays
  await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Notes', type: 'text', value: 'Third' }, { key: 'Due', type: 'text', value: 'soon' }, { key: 'Site', type: 'url', value: null }] } })
  await editor.getByLabel('Value').press('Enter')
  await expect(editor).toHaveCount(0)
  expect((await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties).toMatchObject([{ key: 'Notes' }, { key: 'Due', type: 'text', value: '2026-11-02' }, { key: 'Site' }])
  await page.unroute('**/api/pages/*/properties')

  // removing one leaves the one that is being edited open
  await props.getByRole('button', { name: 'Due', exact: true }).click()
  await props.getByRole('button', { name: 'Edit name and type' }).click()
  await page.getByLabel('Property name').fill('Deadline')
  page.once('dialog', (d) => void d.accept())
  await props.getByRole('button', { name: 'Notes', exact: true }).click()
  await props.getByRole('button', { name: 'Remove from this page…' }).click()
  await expect(value('Notes')).toHaveCount(0)
  await expect(page.getByLabel('Property name')).toHaveValue('Deadline')
  await props.getByRole('button', { name: 'Save' }).click()
  await expect(value('Deadline')).toContainText('2026-11-02')

  // what is being typed isn't taken along to another page
  await page.goto(`/pages/${other}`)
  await expect(value('Phase')).toContainText('Review')
  await value('See').getByRole('link', { name: 'Click to change' }).click()
  await expect(value('Deadline')).toContainText('2026-11-02')
  await value('Deadline').click()
  await editor.getByRole('textbox').fill('lost')
  await page.goBack()
  await expect(value('Phase')).toContainText('Review')
  await expect(editor).toHaveCount(0)

  // while the page is only read, a click changes nothing
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  await expect(value('Phase')).toContainText('Review')
  await expect(props.locator('.cell-edit')).toHaveCount(0)
  await value('Phase').getByText('Review').click()
  await expect(editor).toHaveCount(0)
  await ctx.close()
})

test('the values of a property are coloured, renamed and removed for the whole space', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Machines')
  const add = async (title: string, state: string, parts: string[]) => {
    const id = await create(title, parent)
    const properties = [{ key: 'Machine state', type: 'select', value: state }, { key: 'Parts', type: 'multiselect', value: parts }]
    const r = await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })
    expect(r.ok(), await r.text()).toBe(true)
    return id
  }
  const mill = await add('Mill', 'In progress', ['Motor', 'Belt'])
  const lathe = await add('Lathe', 'In progress', ['Belt'])
  await add('Press', 'Done', ['Pump'])
  const views = JSON.stringify([{ name: 'All', headings: 'Machine state, Parts' }, { name: 'Board', group: 'Machine state', groupValues: 'Done:red, In progress:blue' }])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })
  const saved = async (id: string) => (await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties.map((p: { value: unknown }) => p.value)

  const page = await ctx.newPage()
  await page.goto(`/pages/${mill}`)
  const props = page.getByRole('table', { name: 'Page properties' })
  const chip = (text: string) => props.locator('.prop-chip').filter({ hasText: text })
  await expect(chip('In progress')).toHaveAttribute('data-color', 'blue')
  const options = page.getByRole('dialog', { name: 'Options of “Machine state”' })
  const option = (name: string) => options.getByRole('group', { name, exact: true })

  // from the menu of the name: a colour, for all pages
  await props.getByRole('button', { name: 'Machine state', exact: true }).click()
  await props.getByRole('button', { name: 'Edit options…' }).click()
  await expect(option('In progress')).toContainText('2 pages')
  await expect(option('Done')).toContainText('1 page')
  await option('In progress').getByLabel('Colour of “In progress”').selectOption('Purple')
  await expect(chip('In progress')).toHaveAttribute('data-color', 'purple')
  // a new name: asks first, and Cancel puts the old one back
  const name = options.getByLabel('Name of “In progress”')
  await name.fill('Being repaired')
  page.once('dialog', (d) => { expect(d.message()).toContain('Pages that change: 2'); void d.dismiss() })
  await name.press('Enter')
  await option('In progress').getByRole('button', { name: 'Cancel' }).click()
  await expect(name).toHaveValue('In progress')
  expect(await saved(lathe)).toEqual(['In progress', ['Belt']])
  await name.fill('Being repaired')
  page.once('dialog', (d) => void d.accept())
  await option('In progress').getByRole('button', { name: 'Rename' }).click()
  await expect(option('Being repaired')).toContainText('2 pages')
  await expect(chip('Being repaired')).toHaveAttribute('data-color', 'purple')
  expect(await saved(lathe)).toEqual(['Being repaired', ['Belt']])
  await page.keyboard.press('Escape')
  await expect(options).toHaveCount(0)
  await expect(props.getByRole('button', { name: 'Machine state', exact: true })).toBeFocused()

  // the report has the same colours, but for one that a view sets
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  await expect(report.locator('.board-tag').filter({ hasText: 'Being repaired' }).first()).toHaveAttribute('data-color', 'purple')
  await report.getByRole('tab', { name: 'Board' }).click()
  await expect(report.getByRole('region', { name: 'Being repaired' }).locator('header .board-tag')).toHaveAttribute('data-color', 'purple')
  await expect(report.getByRole('region', { name: 'Done' }).locator('header .board-tag')).toHaveAttribute('data-color', 'red')

  // also in a column without a page, and a view can go back to the usual colour
  const h = { headers, data: { property: 'Machine state', value: 'Done', color: 'pink' } }
  await ctx.request.put('/api/spaces/PRODUCT/properties/options', h)
  await ctx.request.put('/api/spaces/PRODUCT/properties/options', { headers, data: { ...h.data, value: 'In progress', color: 'brown' } })
  await page.reload()
  const column = (name: string) => report.getByRole('region', { name }).locator('header .board-tag')
  await expect(column('In progress')).toHaveAttribute('data-color', 'brown')
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Colour of “In progress”').selectOption('Blue')
  await expect(column('In progress')).toHaveAttribute('data-color', 'blue')
  await settings.getByLabel('Colour of “Done”').selectOption('Green')
  await expect(column('Done')).toHaveAttribute('data-color', 'green')
  await page.keyboard.press('Escape')

  // from a cell: what was changed there is saved first
  await report.getByRole('tab', { name: 'All' }).click()
  await report.getByRole('button', { name: 'Change Parts of “Lathe”' }).click()
  const cell = page.locator('.cell-editor')
  await cell.getByLabel('Value').fill('Lamp')
  await cell.getByRole('button', { name: 'Edit options…' }).click()
  const parts = page.getByRole('dialog', { name: 'Options of “Parts”' })
  await expect(parts.getByRole('group')).toHaveCount(4)
  await expect(cell).toHaveCount(0)
  // to a name in use: both become one
  page.once('dialog', (d) => { expect(d.message()).toContain('already in use'); void d.accept() })
  await parts.getByLabel('Name of “Motor”').fill('belt')
  await parts.getByLabel('Name of “Motor”').press('Enter')
  await expect(parts.getByRole('group')).toHaveCount(3)
  expect(await saved(mill)).toEqual(['Being repaired', ['Belt']])
  page.once('dialog', (d) => void d.accept())
  await parts.getByRole('button', { name: 'Remove “Belt” from all pages…' }).click()
  await expect(parts.getByRole('group')).toHaveCount(2)
  expect([await saved(mill), await saved(lathe)]).toEqual([['Being repaired', null], ['Being repaired', ['Lamp']]])
  await parts.getByRole('button', { name: 'Close' }).click()
  await expect(report.locator('tbody')).not.toContainText('Belt')
  await ctx.close()
})

test('a person property takes several people, in the panel and in the cells of a report', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const people: Record<string, string> = {}
  for (const name of ['Odette Marsh', 'Lee, Quincy']) {
    const r = await ctx.request.post('/api/users', { headers, data: { name, email: `${name.replace(/\W+/g, '.').toLowerCase()}@example.com`, password: 'correct horse battery', role: 'member' } })
    expect(r.status()).toBe(201)
    people[name] = (await r.json()).id
  }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const report = await create('Who watches what')
  const pump = await create('Pump station', report)
  const valve = await create('Valve block', report)
  await ctx.request.put(`/api/pages/${valve}/properties`, { headers, data: { properties: [{ key: 'Observers', type: 'user', value: people['Odette Marsh'] }] } })
  await ctx.request.put(`/api/pages/${report}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self' } } }] } } })
  const observers = async (id: string) => (await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties[0].value

  const page = await ctx.newPage()
  await page.goto(`/pages/${pump}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Add property').click()
  await page.getByLabel('Property name').fill('Observers')
  await expect(page.getByLabel('Property type')).toHaveValue('user')
  const props = page.getByRole('table', { name: 'Page properties' })
  const search = props.getByLabel('Search people')
  const found = props.getByRole('listbox', { name: 'People' }).getByRole('option')
  await search.fill('quincy')
  await found.filter({ hasText: 'Lee, Quincy' }).click()
  await expect(search).toBeFocused()
  await search.fill('odette')
  await expect(found).toHaveCount(1)
  await search.press('Enter')
  await expect(props.locator('.prop-labels .prop-person')).toHaveText([/Lee, Quincy/, /Odette Marsh/])
  // nobody is offered twice
  await search.fill('odette')
  await expect(found).toHaveCount(0)
  await search.fill('')
  await props.getByRole('button', { name: 'Save' }).click()
  await expect(props.getByRole('link')).toHaveText([/Lee, Quincy/, /Odette Marsh/])
  expect(await observers(pump)).toEqual([people['Lee, Quincy'], people['Odette Marsh']])

  // the cell of a report: one more, then one less
  await page.goto(`/pages/${report}`)
  const cell = (title: string) => page.getByRole('row', { name: title }).getByRole('cell').nth(1)
  await expect(cell('Pump station').getByRole('link')).toHaveCount(2, { timeout: 20_000 })
  await page.getByRole('button', { name: 'Change Observers of “Valve block”' }).click()
  const editor = page.getByRole('dialog', { name: 'Observers' })
  await editor.getByLabel('Search people').fill('quincy')
  await editor.getByRole('option', { name: 'Lee, Quincy' }).click()
  await editor.getByLabel('Search people').press('Enter')
  await expect(editor).toHaveCount(0)
  await expect(cell('Valve block').getByRole('link')).toHaveText([/Odette Marsh/, /Lee, Quincy/])
  await page.getByRole('button', { name: 'Change Observers of “Valve block”' }).click()
  await editor.getByRole('button', { name: 'Remove Odette Marsh' }).click()
  await page.getByPlaceholder('Untitled').click()
  await expect(editor).toHaveCount(0)
  await expect(cell('Valve block').getByRole('link')).toHaveText([/Lee, Quincy/])
  expect(await observers(valve)).toBe(people['Lee, Quincy'])

  // on a board a page is in the column of each person
  await ctx.request.put(`/api/pages/${report}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', group: 'Observers' } } }] } } })
  await page.reload()
  const column = (name: string) => page.getByRole('region', { name, exact: true })
  await expect(column('Lee, Quincy')).toContainText('Pump station', { timeout: 20_000 })
  await expect(column('Lee, Quincy')).toContainText('Valve block')
  await expect(column('Odette Marsh')).toContainText('Pump station')
  await expect(column('Odette Marsh')).not.toContainText('Valve block')
  await ctx.close()
})

test('a file property holds files of the page, uploaded or picked in the panel and in the cells of a report', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const report = await create('Certificates')
  const pump = await create('Pump P1', report)
  const valve = await create('Valve V1', report)
  await ctx.request.put(`/api/pages/${valve}/properties`, { headers, data: { properties: [{ key: 'Papers', type: 'file', value: null }] } })
  await ctx.request.put(`/api/pages/${report}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self' } } }] } } })
  const file = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
  const names = async (id: string) => ((await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties[0].files ?? []).map((f: { filename: string }) => f.filename)

  const page = await ctx.newPage()
  await page.goto(`/pages/${pump}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Add property').click()
  await page.getByLabel('Property name').fill('Papers')
  await expect(page.getByLabel('Property type')).toHaveValue('file')
  const props = page.getByRole('table', { name: 'Page properties' })
  await props.locator('input[type=file]').setInputFiles([file('manual.txt'), file('test report.txt')])
  await expect(props.getByRole('button', { name: /^Remove / })).toHaveCount(2)
  await props.getByRole('button', { name: 'Remove manual.txt' }).click()
  // it is still attached to the page, and can be picked again
  await props.getByRole('option', { name: 'manual.txt' }).click()
  await props.getByRole('button', { name: 'Save' }).click()
  await expect(props.getByRole('link')).toHaveText([/test report\.txt/, /manual\.txt/])
  expect(await names(pump)).toEqual(['test report.txt', 'manual.txt'])
  // another type and back: what is listed is what is saved
  await props.getByRole('button', { name: 'Papers', exact: true }).click()
  await props.getByRole('button', { name: 'Edit name and type' }).click()
  await expect(props.getByRole('button', { name: /^Remove / })).toHaveCount(2)
  await page.getByLabel('Property type').selectOption('text')
  await page.getByLabel('Property type').selectOption('file')
  await expect(props.getByRole('option', { name: 'manual.txt' })).toBeVisible()
  await expect(props.getByRole('button', { name: /^Remove / })).toHaveCount(0)
  await props.getByRole('button', { name: 'Cancel' }).click()

  // in the cell of a report: a click elsewhere waits for the upload, then saves
  await page.goto(`/pages/${report}`)
  const cell = (title: string) => page.getByRole('row', { name: title }).getByRole('cell').nth(1)
  await expect(cell('Pump P1').getByRole('link')).toHaveCount(2, { timeout: 20_000 })
  await page.getByRole('button', { name: 'Change Papers of “Valve V1”' }).click()
  const editor = page.getByRole('dialog', { name: 'Papers' })
  let go = () => {}
  const held = new Promise<void>((resolve) => { go = resolve })
  await page.route('**/attachments', async (route) => { if (route.request().method() === 'POST') await held; await route.continue() })
  await editor.locator('input[type=file]').setInputFiles(file('drawing.txt'))
  await expect(editor.getByRole('button', { name: 'Uploading…' })).toBeVisible()
  await page.getByPlaceholder('Untitled').click()
  await expect(editor).toBeVisible()
  go()
  await expect(editor.getByRole('button', { name: 'Remove drawing.txt' })).toBeVisible()
  await page.getByPlaceholder('Untitled').click()
  await expect(editor).toHaveCount(0)
  await expect(cell('Valve V1').getByRole('link')).toHaveText([/drawing\.txt/])
  const href = await cell('Valve V1').getByRole('link').getAttribute('href')
  expect(await (await ctx.request.get(href!)).text()).toBe('drawing.txt')
  expect(await names(valve)).toEqual(['drawing.txt'])

  // another cell opened during the upload: the file still gets into the first one
  const again = new Promise<void>((resolve) => { go = resolve })
  await page.unroute('**/attachments')
  await page.route('**/attachments', async (route) => { if (route.request().method() === 'POST') await again; await route.continue() })
  await page.getByRole('button', { name: 'Change Papers of “Valve V1”' }).click()
  await editor.locator('input[type=file]').setInputFiles(file('late.txt'))
  await expect(editor.getByRole('button', { name: 'Uploading…' })).toBeVisible()
  await page.getByRole('button', { name: 'Change Papers of “Pump P1”' }).click({ force: true })
  await expect(page.getByRole('dialog', { name: 'Change Papers of “Pump P1”' })).toBeVisible()
  go()
  await expect(cell('Valve V1').getByRole('link')).toHaveText([/drawing\.txt/, /late\.txt/])
  expect(await names(valve)).toEqual(['drawing.txt', 'late.txt'])
  expect(await names(pump)).toEqual(['test report.txt', 'manual.txt'])

  // the menu beside a file, in a cell: another name, which keeps its ending
  const menu = (name: string) => page.getByRole('button', { name: `More for ${name}`, exact: true })
  const action = (name: string) => page.locator('.file-menu').getByRole('button', { name })
  await menu('drawing.txt').click()
  await expect(editor).toHaveCount(0)
  page.once('dialog', (d) => { expect(d.defaultValue()).toBe('drawing'); void d.accept('Front view 12.05') })
  await action('Rename…').click()
  await expect(cell('Valve V1').getByRole('link')).toHaveText([/Front view 12\.05\.txt/, /late\.txt/])
  await expect(cell('Valve V1').getByRole('link').first()).toHaveAttribute('href', /name=Front%20view%2012\.05\.txt$/)
  // with the keyboard, and with the ending typed too
  await menu('Front view 12.05.txt').press('Enter')
  await expect(page.locator('.file-menu').getByRole('link', { name: 'Open' })).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(action('Delete the file…')).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('ArrowDown')
  await expect(action('Rename…')).toBeFocused()
  page.once('dialog', (d) => void d.accept('Front view.TXT'))
  await page.keyboard.press('Enter')
  await expect(cell('Valve V1').getByRole('link')).toHaveText([/Front view\.txt/, /late\.txt/])
  expect(await (await ctx.request.get(href!)).text()).toBe('drawing.txt')
  // one that the page has: refused
  await menu('late.txt').click()
  page.once('dialog', (d) => void d.accept('Front view.txt'))
  await action('Rename…').click()
  await expect(page.getByText('this page already has a file named Front view.txt')).toBeVisible()
  // out of the property, but not off the page
  const attached = async () => (await (await ctx.request.get(`/api/pages/${valve}/attachments`)).json()).map((f: { filename: string }) => f.filename)
  await menu('late.txt').click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.file-menu')).toHaveCount(0)
  await expect(menu('late.txt')).toBeFocused()
  await menu('late.txt').click()
  await action('Remove from this property').click()
  await expect(cell('Valve V1').getByRole('link')).toHaveText([/Front view\.txt/])
  expect(await attached()).toEqual(['Front view.txt', 'late.txt'])
  // in the panel of the page: deleting asks first
  await page.goto(`/pages/${valve}`)
  await menu('Front view.txt').click()
  page.once('dialog', (d) => void d.dismiss())
  await action('Delete the file…').click()
  expect(await names(valve)).toEqual(['Front view.txt'])
  await menu('Front view.txt').click()
  page.once('dialog', (d) => void d.accept())
  await action('Delete the file…').click()
  await expect(props.getByRole('link')).toHaveCount(0)
  expect(await attached()).toEqual(['late.txt'])
  // while the page is only read there is no menu
  await page.goto(`/pages/${pump}`)
  await expect(menu('manual.txt')).toBeVisible()
  await page.getByRole('button', { name: 'Done editing', exact: true }).click()
  await expect(props.getByRole('link', { name: 'manual.txt' })).toBeVisible()
  await expect(menu('manual.txt')).toHaveCount(0)
  await ctx.close()
})

test('a number is typed with a comma or a point, and everyone sees it as in their language', async ({ browser }) => {
  const headers = { 'x-wikicraft': '1' }
  // (Dutch browsers have a comma, and the wiki is in English there)
  const english = await browser.newContext({ storageState: ownerState, locale: 'en-US' })
  const dutch = await browser.newContext({ storageState: ownerState, locale: 'nl-NL' })
  const create = async (title: string, parentId?: string) => {
    const r = await english.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Weights')
  const id = await create('Parcel', parent)
  await english.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Weight', type: 'number', value: 7 }] } })
  await english.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', headings: 'Weight' } } }] } } })
  const saved = async () => (await (await english.request.get(`/api/pages/${id}/properties`)).json()).properties[0].value
  const open = async (ctx: BrowserContext) => {
    const page = await ctx.newPage()
    await page.goto(`/pages/${parent}`)
    const cell = page.locator('[data-macro="detailssummary"] .table-row', { hasText: 'Parcel' }).locator('td').nth(1)
    await expect(cell).toBeVisible({ timeout: 20_000 })
    const input = page.locator('.cell-editor').getByLabel('Value')
    const type = async (text: string) => {
      await cell.click()
      await input.fill('')
      await input.pressSequentially(text)
      await input.press('Enter')
    }
    return { page, cell, input, type }
  }

  const en = await open(english)
  for (const [text, value, shown] of [['1,5', 1.5, '1.5'], ['2.5', 2.5, '2.5'], ['1.234,5', 1234.5, '1,234.5'], ['1,200', 1200, '1,200']] as const) {
    await en.type(text)
    await expect(en.cell).toHaveText(shown)
    await expect.poll(saved).toBe(value)
  }
  const nl = await open(dutch)
  await expect(nl.cell).toHaveText('1.200')
  for (const [text, value, shown] of [['1.5', 1.5, '1,5'], ['1.300', 1300, '1.300'], ['1234,5', 1234.5, '1.234,5']] as const) {
    await nl.type(text)
    await expect(nl.cell).toHaveText(shown)
    await expect.poll(saved).toBe(value)
  }
  await nl.cell.click()
  await expect(nl.input).toHaveValue('1234,5')
  await nl.page.keyboard.press('Escape')
  await en.page.reload()
  await expect(en.cell).toHaveText('1,234.5', { timeout: 20_000 })

  // what is no number is not saved, and says so
  await en.type('12abc')
  await expect(en.page.locator('.cell-editor').getByRole('alert')).toHaveText('This is not a number.')
  await en.page.locator('h1, .page-title').first().click()
  await expect(en.page.locator('.cell-editor')).toHaveCount(0)
  await expect(en.page.getByText('“12abc” is not a number. The value was not changed.')).toBeVisible()
  await expect(en.cell).toHaveText('1,234.5')
  expect(await saved()).toBe(1234.5)
  // and it can be emptied
  await en.type('')
  await expect.poll(saved).toBe(null)

  // a text that becomes a number is read in the same way
  await english.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Weight', type: 'text', value: '1.200' }] } })
  await nl.page.goto(`/pages/${id}`)
  await nl.page.getByRole('button', { name: 'Weight', exact: true }).click()
  await nl.page.getByRole('button', { name: 'Edit name and type' }).click()
  const form = nl.page.locator('.page-prop-editor')
  await form.getByLabel('Property type').selectOption('number')
  await expect(form.getByLabel('Value')).toHaveValue('1.200')
  await form.getByLabel('Value').fill('12abc')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByRole('alert')).toHaveText('This is not a number.')
  await form.getByLabel('Value').fill('1.200')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toHaveCount(0)
  await expect.poll(saved).toBe(1200)

  await english.close()
  await dutch.close()
})

test('properties are changed in the cells of a report, and pages added below it', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Sensor tests')
  const add = async (title: string, properties: object[]) => {
    const id = await create(title, parent)
    const r = await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })
    expect(r.ok(), await r.text()).toBe(true)
    return id
  }
  const first = await add('First run', [
    { key: 'Result', type: 'select', value: 'Open' },
    { key: 'Gases', type: 'multiselect', value: ['CO'] },
    { key: 'Runs', type: 'number', value: 2 },
    { key: 'Due', type: 'date', value: null },
    { key: 'Notes', type: 'text', value: 'warm up' },
    { key: 'Lead', type: 'user', value: (await (await ctx.request.get('/api/me')).json()).user.id },
  ])
  await add('Second run', [{ key: 'Result', type: 'select', value: 'Passed' }])
  const headings = 'Result, Gases, Runs, Due, Notes, Lead'
  const views = JSON.stringify([{ name: 'All', headings }, { name: 'By result', layout: 'table', group: 'Result', headings }])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })
  const saved = async (id: string) => Object.fromEntries((await (await ctx.request.get(`/api/pages/${id}/properties`)).json()).properties.map((p: { key: string; value: unknown }) => [p.key, p.value]))

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  await expect(page.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
  const report = page.locator('[data-macro="detailssummary"]')
  const cell = (title: string, column: number) => report.locator('.table-row', { hasText: title }).locator('td').nth(column)
  const editor = page.locator('.cell-editor')

  // a value used before is picked with one click
  await cell('First run', 1).click()
  await expect(page.locator('.bubble-menu, .bubble')).toHaveCount(0)
  await editor.getByRole('button', { name: 'Passed' }).click()
  await expect(editor).toHaveCount(0)
  await expect(cell('First run', 1)).toHaveText('Passed')
  // Enter saves, a click elsewhere too; the other properties stay
  await cell('First run', 3).click()
  await editor.getByLabel('Value').fill('7')
  await editor.getByLabel('Value').press('Enter')
  await expect(cell('First run', 3)).toHaveText('7')
  await cell('First run', 4).click()
  await editor.getByLabel('Value').fill('2026-03-09')
  await page.locator('h1, .page-title').first().click()
  await expect(editor).toHaveCount(0)
  await cell('First run', 2).click()
  await editor.getByLabel('Value').pressSequentially('H2,')
  await editor.getByLabel('Value').press('Enter')
  await expect(cell('First run', 2).locator('.board-tag, .prop-chip')).toHaveText(['CO', 'H2'])
  await expect.poll(() => saved(first)).toMatchObject({ Result: 'Passed', Gases: ['CO', 'H2'], Runs: 7, Due: '2026-03-09', Notes: 'warm up' })
  // Escape leaves it as it was
  await cell('First run', 5).click()
  await editor.getByLabel('Value').fill('something else')
  await editor.getByLabel('Value').press('Escape')
  await expect(editor).toHaveCount(0)
  await expect(cell('First run', 5)).toHaveText('warm up')
  // with the keyboard, and for a property the page doesn't have yet
  await report.getByRole('button', { name: 'Change Runs of “Second run”' }).press('Enter')
  await editor.getByLabel('Value').fill('3')
  await editor.getByLabel('Value').press('Enter')
  await expect(cell('Second run', 3)).toHaveText('3')
  await expect(report.getByRole('button', { name: 'Change Runs of “Second run”' })).toBeFocused()

  // on to the next cell while the first is still being saved: both values are kept
  await page.route('**/api/pages/*/properties', async (route) => {
    if (route.request().method() === 'PUT') await new Promise((r) => setTimeout(r, 700))
    await route.continue()
  })
  await cell('First run', 3).click()
  await editor.getByLabel('Value').fill('8')
  await cell('First run', 5).click()
  await editor.getByLabel('Value').fill('cooled')
  await expect(cell('First run', 3)).toHaveText('8')
  await expect(editor.getByLabel('Value')).toHaveValue('cooled')
  await expect(editor.getByLabel('Value')).toBeFocused()
  await cell('First run', 3).click()
  await editor.getByLabel('Value').fill('9')
  await editor.getByLabel('Value').press('Tab')
  await expect(editor).toHaveCount(0)
  await expect.poll(() => saved(first)).toMatchObject({ Runs: 9, Notes: 'cooled' })
  await page.unroute('**/api/pages/*/properties')
  // a person who isn't picked yet doesn't replace the one there, and typing goes to the labels' input
  await cell('First run', 6).locator('.cell-edit').click({ force: true })
  await editor.getByRole('button', { name: /^Remove / }).click()
  await expect(editor.getByLabel('Search people')).toBeFocused()
  await editor.getByLabel('Search people').fill('zzz')
  await editor.getByLabel('Search people').press('Enter')
  await expect(editor).toHaveCount(1)
  await editor.getByLabel('Search people').press('Escape')
  await cell('First run', 2).click()
  await expect(editor.getByLabel('Value')).toBeFocused()
  await page.keyboard.press('Escape')
  expect((await saved(first)).Lead).toBeTruthy()

  // a new page below the table, and one in a group
  await report.getByRole('button', { name: 'New page' }).click()
  await report.getByLabel('Title of the new page').fill('Third run')
  await report.getByLabel('Title of the new page').press('Enter')
  await expect(cell('Third run', 1)).toHaveText('')
  await report.getByRole('tab', { name: 'By result' }).click()
  const passed = report.locator('tbody').filter({ has: page.getByRole('button', { name: 'Passed', exact: true }) })
  await passed.getByRole('button', { name: 'New page' }).click()
  await report.getByLabel('Title of the new page').fill('Fourth run')
  await report.getByLabel('Title of the new page').press('Enter')
  await expect(passed.locator('.table-row td:first-child')).toHaveText(['First run', 'Fourth run', 'Second run'])
  await ctx.close()

  // who can't edit the pages can't change them here
  const reader = await browser.newContext()
  const other = await reader.newPage()
  await other.goto(`/pages/${parent}`)
  await expect(other.locator('.cell-edit')).toHaveCount(0)
  await reader.close()
})

test('the page of a row or card opens beside the report', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, markdown: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, markdown, parentId } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Preview tasks', 'x')
  let two = ''
  for (const title of ['Preview one', 'Preview two']) {
    const id = two = await create(title, `Text of ${title}`, parent)
    await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Stage', type: 'text', value: 'Early' }] } })
  }
  const report = { type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', headings: 'Stage', sortBy: 'Title', views: JSON.stringify([{ name: 'Table', headings: 'Stage' }, { name: 'Board', group: 'Stage' }]) } } }
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [report, { type: 'paragraph' }] } } })
  await page.goto(`/pages/${parent}`)
  const preview = page.locator('.page-preview')
  const row = (title: string) => page.locator('tr.table-row', { hasText: title })
  const open = async (title: string) => {
    await row(title).locator('.cell-title').hover()
    await page.getByRole('button', { name: `Open “${title}” beside this page` }).click()
    await expect(preview.getByRole('heading', { name: title })).toBeVisible()
    await expect(preview).toContainText(`Text of ${title}`)
  }
  await open('Preview one')
  // the report stays usable: the next row takes the place of this one
  await open('Preview two')
  await expect(preview).toHaveCount(1)
  // a property changed here is changed in the table
  await preview.getByRole('button', { name: 'Stage', exact: true }).click()
  await preview.getByRole('button', { name: 'Edit name and type' }).click()
  await preview.locator('.page-props').getByRole('textbox').last().fill('Late')
  // Escape is for the input first
  await page.keyboard.press('Escape')
  await expect(preview).toContainText('Early')
  await preview.getByRole('button', { name: 'Stage', exact: true }).click()
  await preview.getByRole('button', { name: 'Edit name and type' }).click()
  await preview.locator('.page-props').getByRole('textbox').last().fill('Late')
  // meanwhile somebody else changes the page: both changes stay
  await ctx.request.put(`/api/pages/${two}/properties`, { headers, data: { properties: [{ key: 'Stage', type: 'text', value: 'Early' }, { key: 'Reviewer', type: 'text', value: 'Dee' }] } })
  await preview.getByRole('button', { name: 'Save' }).click()
  await expect(row('Preview two')).toContainText('Late')
  await expect(preview).toContainText('Dee')
  // a dialog above takes Escape first
  await page.keyboard.press('ControlOrMeta+k')
  await page.keyboard.press('Escape')
  await expect(preview).toBeVisible()
  await expect(row('Preview one')).toContainText('Early')
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  // a card of a board, and from there to the page itself
  await page.getByRole('tab', { name: 'Board' }).click()
  await page.locator('.props-board-card', { hasText: 'Preview one' }).hover()
  await page.getByRole('button', { name: 'Open “Preview one” beside this page' }).click()
  await preview.getByRole('link', { name: 'Open page' }).click()
  await expect(preview).toHaveCount(0)
  await expect(page.locator('.page-title')).toHaveValue('Preview one')
  await ctx.close()
})

test('the preview beside a report gets the width that is dragged, and keeps it', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, markdown: `Text of ${title}`, parentId } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Width tasks')
  const task = await create('Width one', parent)
  await ctx.request.put(`/api/pages/${task}/properties`, { headers, data: { properties: [{ key: 'Stage', type: 'text', value: 'Early' }] } })
  const report = { type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views: JSON.stringify([{ name: 'List', openIn: 'side' }]) } } }
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [report, { type: 'paragraph' }] } } })
  await page.goto(`/pages/${parent}`)
  const preview = page.locator('.page-preview')
  const edge = page.getByRole('separator', { name: 'Preview width' })
  const width = async () => Math.round((await preview.boundingBox())!.width)
  const open = async () => {
    await page.locator('tr.table-row').getByRole('link', { name: 'Width one' }).click()
    await expect(preview).toContainText('Text of Width one')
  }
  await open()
  const standard = await width()
  expect(standard).toBe(Math.round(1280 * 0.48))
  const drag = async (to: number) => {
    const box = (await edge.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, 400)
    await page.mouse.down()
    await page.mouse.move(to, 400, { steps: 5 })
    await page.mouse.up()
  }
  await drag(480)
  await expect.poll(width).toBe(800)
  // not narrower than can be read
  await drag(1200)
  await expect.poll(width).toBe(360)
  await edge.focus()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(width).toBe(376)
  await expect(edge).toHaveAttribute('aria-valuenow', '376')
  // the next preview has it too, also after a reload; the window in the centre has its own width
  await page.reload()
  await open()
  expect(await width()).toBe(376)
  await preview.getByRole('button', { name: 'Show in the centre' }).click()
  await expect(edge).toHaveCount(0)
  expect(await width()).toBe(860)
  await preview.getByRole('button', { name: 'Show beside the page' }).click()
  await expect.poll(width).toBe(376)
  // in a smaller window it leaves some of the page, and is back in the larger one
  await drag(20)
  await expect.poll(width).toBe(1178)
  await page.setViewportSize({ width: 1000, height: 800 })
  await expect.poll(width).toBe(920)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect.poll(width).toBe(1178)
  // a drag in the smaller window starts from the width it has there
  await page.setViewportSize({ width: 1000, height: 800 })
  await expect.poll(width).toBe(920)
  await drag(300)
  await expect.poll(async () => Math.abs((await width()) - 700)).toBeLessThan(3)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(edge).toHaveAttribute('aria-valuemax', '1178')
  await edge.dblclick()
  await expect.poll(width).toBe(standard)

  // the navigation is resized the same way
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  const sidebar = page.locator('#navigation-sidebar')
  const side = page.getByRole('separator', { name: 'Navigation sidebar width' })
  const before = Math.round((await sidebar.boundingBox())!.width)
  await side.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(before + 16)
  await side.dblclick()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(280)
  await ctx.close()
})

test('a view can open its pages at the side or in the centre with a click on the name', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, markdown: `Text of ${title}`, parentId } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Centre tasks')
  const task = await create('Centre one', parent)
  await ctx.request.put(`/api/pages/${task}/properties`, { headers, data: { properties: [{ key: 'Stage', type: 'text', value: 'Early' }] } })
  const report = { type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', headings: 'Stage', views: JSON.stringify([{ name: 'List', headings: 'Stage' }, { name: 'Cards', group: 'Stage', openIn: 'side' }]) } } }
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [report, { type: 'paragraph' }] } } })
  await page.goto(`/pages/${parent}`)
  const preview = page.locator('.page-preview')
  const name = page.locator('tr.table-row').getByRole('link', { name: 'Centre one' })
  await page.getByRole('button', { name: 'View settings' }).click()
  await page.getByRole('button', { name: /^Open pages/ }).click()
  await page.getByRole('button', { name: 'In the centre' }).click()
  await expect(page.getByRole('button', { name: 'In the centre' })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Done editing' }).click()
  await name.click()
  const dialog = page.getByRole('dialog', { name: 'Preview of “Centre one”' })
  await expect(dialog).toContainText('Text of Centre one')
  const box = (await dialog.boundingBox())!
  expect(Math.abs(box.x + box.width / 2 - page.viewportSize()!.width / 2)).toBeLessThan(2)
  // to the side and back; what is being typed stays
  await dialog.getByRole('button', { name: 'Stage', exact: true }).click()
  await dialog.getByRole('button', { name: 'Edit name and type' }).click()
  await dialog.locator('.page-props').getByRole('textbox').last().fill('Late')
  await dialog.getByRole('button', { name: 'Show beside the page' }).click()
  await expect(dialog).toHaveCount(0)
  await preview.getByRole('button', { name: 'Show in the centre' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('tr.table-row')).toContainText('Late')
  // a click beside the window closes it, Escape too
  await page.mouse.click(8, 300)
  await expect(preview).toHaveCount(0)
  await expect(name).toBeFocused()
  await expect(page.locator('.page-title')).toHaveValue('Centre tasks')
  await name.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(name).toBeFocused()
  // the choice belongs to the view, and was saved with the page
  await page.reload()
  await name.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  const tab = ctx.waitForEvent('page')
  await name.click({ modifiers: ['ControlOrMeta'] })
  await expect((await tab).locator('.page-title')).toHaveValue('Centre one')
  await (await tab).close()
  await expect(preview).toHaveCount(0)
  await page.getByRole('tab', { name: 'Cards' }).click()
  await page.locator('.props-board-card').getByRole('link', { name: 'Centre one' }).click()
  await expect(preview).toContainText('Text of Centre one')
  await expect(dialog).toHaveCount(0)
  // an open preview stays where it is when the view changes
  await page.getByRole('tab', { name: 'List' }).click()
  await expect(name).toBeVisible()
  await expect(preview).toBeVisible()
  await expect(dialog).toHaveCount(0)
  const other = ctx.waitForEvent('page')
  await preview.getByRole('link', { name: 'Open page' }).click({ modifiers: ['ControlOrMeta'] })
  await (await other).close()
  await expect(preview).toBeVisible()
  await page.getByRole('tab', { name: 'Cards' }).click()
  // a small window has no room for it
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 700, height: 800 })
  await page.locator('.props-board-card').getByRole('link', { name: 'Centre one' }).click()
  await expect(page.locator('.page-title')).toHaveValue('Centre one')
  await ctx.close()
})

test('a table can be grouped by a property, with a section for each value that folds', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Release tasks')
  const project = await create('Mobile app')
  const tasks: [string, string | null, string[], number][] = [
    ['Write the notes', 'Doing', ['Ann'], 3],
    ['Fix the login', 'Doing', ['Ann', 'Ben'], 1],
    ['Plan the launch', 'To do', ['Ben'], 2],
    ['Old idea', 'Dropped', [], 4],
    ['No status yet', null, [], 5],
  ]
  for (const [title, state, team, order] of tasks) {
    const id = await create(title, parent)
    const properties = [
      { key: 'State', type: 'select', value: state },
      { key: 'Team', type: 'multiselect', value: team },
      { key: 'Order', type: 'number', value: order },
      { key: 'Project', type: 'page', value: team.length ? project : null },
    ]
    const r = await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties } })
    expect(r.ok(), await r.text()).toBe(true)
  }
  const views = JSON.stringify([
    { name: 'By state', layout: 'table', group: 'State', groupValues: 'To do:red, Doing:blue, Done:green', groupHidden: 'Dropped', headings: 'State, Team, Order', sortBy: 'Order' },
    { name: 'Later values', layout: 'table', group: 'State', groupValues: 'To do, @none' },
    { name: 'All hidden', layout: 'table', group: 'State', groupHidden: 'To do, Doing, Dropped, @none' },
    { name: 'Cards', group: 'State' },
  ])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const groups = report.locator('.macro-table tbody')
  const group = (name: string) => groups.filter({ has: page.getByRole('button', { name, exact: true }) })
  // in the view's order and colours, an empty group too, pages without a value last
  await expect(groups.locator('.table-group').getByRole('button')).toHaveText(['To do', 'Doing', 'Done', 'No value'])
  await expect(group('To do').locator('.table-group .board-tag')).toHaveAttribute('data-color', 'red')
  await expect(groups.locator('.board-count')).toHaveText(['1', '2', '0', '1'])
  await expect(group('Doing').locator('.table-row td:first-child')).toHaveText(['Fix the login', 'Write the notes'])
  await expect(report.getByRole('columnheader')).toHaveText(['Title', 'Team', 'Order'])

  // a folded group stays folded for this reader
  await expect(page.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Doing', exact: true }).click()
  await expect(group('Doing').locator('.table-row')).toHaveCount(0)
  await expect(group('Doing').locator('.board-count')).toHaveText('2')
  await page.reload()
  await expect(page.getByRole('button', { name: 'Doing', exact: true })).toHaveAttribute('aria-expanded', 'false', { timeout: 20_000 })
  await page.getByRole('button', { name: 'Doing', exact: true }).click()
  await expect(group('Doing').locator('.table-row')).toHaveCount(2)

  // a page with several labels is in the group of each, and linked pages show their title
  await expect(page.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Group by').selectOption('Team')
  await expect(group('Ann').locator('.table-row td:first-child')).toHaveText(['Fix the login', 'Write the notes'])
  await expect(group('Ben').locator('.table-row td:first-child')).toHaveText(['Fix the login', 'Plan the launch'])
  await settings.getByLabel('Group by').selectOption('Project')
  await expect(group('Mobile app').locator('.table-row')).toHaveCount(3)
  await settings.getByLabel('Group by').selectOption('State')
  await settings.getByLabel('Add a group').fill('Waiting')
  await settings.getByLabel('Add a group').press('Enter')
  await expect(group('Waiting').locator('.board-count')).toHaveText('0')
  await expect(groups.locator('.table-group').getByRole('button')).toHaveText(['Doing', 'Dropped', 'To do', 'Waiting', 'No value'])
  await settings.getByLabel('Hide empty groups').check()
  await expect(group('Waiting')).toHaveCount(0)

  // as a board the groups are its columns, and back
  await settings.getByRole('button', { name: 'Back' }).click()
  await expect(settings.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: 'Board' }).click()
  await expect(report.getByRole('region', { name: 'Doing' }).locator('.props-board-card')).toHaveCount(2)
  await settings.getByRole('button', { name: 'Table' }).click()
  await expect(group('Doing').locator('.table-row')).toHaveCount(2)
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Group by').selectOption('')
  await expect(report.locator('.table-group')).toHaveCount(0)
  await expect(report.locator('tbody .table-row')).toHaveCount(5)

  // a group without a layout is a board, as before
  await page.keyboard.press('Escape')
  await report.getByRole('tab', { name: 'Cards' }).click()
  await expect(report.getByRole('region', { name: 'Dropped' })).toContainText('Old idea')

  // values that are not in the saved order come before the pages without one
  await report.getByRole('tab', { name: 'Later values' }).click()
  await expect(groups.locator('.table-group').getByRole('button')).toHaveText(['To do', 'Doing', 'Dropped', 'No value'])
  await report.getByRole('tab', { name: 'All hidden' }).click()
  await expect(report).toContainText('No pages with matching properties.')
  await expect(report.locator('table')).toHaveCount(0)

  // the groups folded in a view are its own, also when it is deleted and the next one takes its place
  await report.getByRole('tab', { name: 'By state' }).click()
  await report.getByRole('button', { name: 'View settings' }).click()
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Group by').selectOption('State')
  await settings.getByRole('button', { name: 'Back' }).click()
  await group('Doing').getByRole('button', { name: 'Doing', exact: true }).click()
  await expect(group('Doing').locator('.table-row')).toHaveCount(0)
  if (!(await settings.isVisible())) await report.getByRole('button', { name: 'View settings' }).click()
  await settings.getByRole('button', { name: 'Delete view' }).click()
  await expect(report.getByRole('tab', { name: 'By state' })).toHaveCount(0)
  await expect(groups.locator('.table-group').getByRole('button')).toHaveText(['To do', 'Doing', 'Dropped', 'No value'])
  await expect(group('Doing').locator('.table-row')).toHaveCount(2)
  await ctx.close()
})

test('a column added to a board while its pages load keeps the other columns', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Slow board')
  for (const [title, phase] of [['First step', 'Done'], ['Second step', 'Open']]) {
    const id = await create(title, parent)
    await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Phase', type: 'select', value: phase }] } })
  }
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self' } } }] } } })

  const page = await ctx.newPage()
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  await expect(report.locator('tr.table-row')).toHaveCount(2)
  // on a slow connection, the column is added before the pages are here
  let answer = () => {}
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route('**/api/reports/properties?*', async (route) => { await held; await route.continue() })
  await report.getByRole('button', { name: 'Add a view' }).click()
  await report.getByRole('group', { name: 'Add a view' }).getByRole('button', { name: 'Board' }).click()
  await report.getByRole('button', { name: 'View settings' }).click()
  const settings = report.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: 'Group' }).click()
  await settings.getByLabel('Group by').selectOption('Phase')
  await settings.getByLabel('Add a column').fill('Waiting')
  await settings.getByLabel('Add a column').press('Enter')
  answer()
  await page.keyboard.press('Escape')
  // Done stays when its last card moves away
  await report.getByLabel('Move “First step” to').selectOption('Waiting')
  await expect(report.getByRole('region', { name: 'Waiting' })).toContainText('First step')
  await expect(report.getByRole('region')).toHaveCount(3)
  await expect(report.getByRole('region', { name: 'Done' })).toBeVisible()
  await ctx.close()
})

test('a report view with another filter does not show the pages of the view before it', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const headers = { 'x-wikicraft': '1' }
  const create = async (title: string, parentId?: string) => {
    const r = await ctx.request.post('/api/pages', { headers, data: { spaceKey: 'PRODUCT', title, parentId, markdown: title } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const parent = await create('Slow views')
  for (const [title, phase] of [['Third step', 'Done'], ['Fourth step', 'Open']]) {
    const id = await create(title, parent)
    await ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Phase', type: 'select', value: phase }] } })
  }
  const views = JSON.stringify([
    { name: 'Unfinished', where: 'Phase != Done' },
    { name: 'By phase', group: 'Phase', groupValues: 'Open, Done' },
    { name: 'All', headings: 'Phase' },
  ])
  await ctx.request.put(`/api/pages/${parent}/content`, { headers, data: { content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params: { parent: '@self', views } } }] } } })

  const page = await ctx.newPage()
  // the pages of the views without a filter take long to arrive
  let answer = () => {}
  const held = new Promise<void>((resolve) => { answer = resolve })
  await page.route((url) => url.pathname === '/api/reports/properties' && !url.searchParams.has('where'), async (route) => { await held; await route.continue() })
  await page.goto(`/pages/${parent}`)
  const report = page.locator('[data-macro="detailssummary"]')
  await expect(report.locator('tr.table-row')).toHaveCount(1)
  await report.getByRole('tab', { name: 'By phase' }).click()
  await expect(report.locator('.spinner')).toBeVisible()
  await expect(report.getByRole('region')).toHaveCount(0)
  answer()
  await expect(report.getByRole('region', { name: 'Done' })).toContainText('Third step')
  await expect(report.locator('.spinner')).toHaveCount(0)
  // a view with the same filter has its pages at once, and so has one that was open before
  await page.route('**/api/reports/properties?*', () => {})
  await report.getByRole('tab', { name: 'All' }).click()
  await expect(report.locator('tr.table-row')).toHaveCount(2)
  await report.getByRole('tab', { name: 'Unfinished' }).click()
  await expect(report.locator('tr.table-row')).toHaveCount(1)
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await ctx.close()
})

test('properties report: cards only move for people who may edit the page, and an imported query can be changed', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, baseURL: test.info().project.use.baseURL })
  const headers = { 'X-Wikicraft': '1' }
  const reader = { name: 'Rita Reader', email: 'rita-board@e2e.test', password: 'board-test-123' }
  const ok = async (sent: ReturnType<typeof ctx.request.get>) => {
    const res = await sent
    const text = await res.text()
    expect(res.ok(), text).toBe(true)
    return text ? JSON.parse(text) : null
  }
  await ok(ctx.request.post('/api/users', { headers, data: { ...reader, role: 'member' } }))
  for (const key of ['BOARD', 'BOARDB']) await ok(ctx.request.post('/api/spaces', { headers, data: { key, name: key, defaultRole: 'editor' } }))
  const create = async (spaceKey: string, title: string, status: string, label: string) => {
    const { id } = await ok(ctx.request.post('/api/pages', { headers, data: { spaceKey, title, markdown: title } }))
    await ok(ctx.request.put(`/api/pages/${id}/properties`, { headers, data: { properties: [{ key: 'Status', type: 'select', value: status }] } }))
    await ok(ctx.request.put(`/api/pages/${id}/labels`, { headers, data: { labels: [label] } }))
    return id as string
  }
  await create('BOARD', 'Open to all', 'Erledigt', 'alpha')
  const locked = await create('BOARD', 'Only for its owner', 'Erledigt', 'beta')
  await create('BOARDB', 'In another space', 'Offen', 'alpha')
  const { user } = await ok(ctx.request.get('/api/me'))
  await ok(ctx.request.put(`/api/pages/${locked}/restrictions`, { headers, data: { restrictions: [{ kind: 'edit', subjectType: 'user', subjectId: user.id }] } }))
  const reportPage = async (title: string, params: object) =>
    (await ok(ctx.request.post('/api/pages', { headers, data: { spaceKey: 'BOARD', title, content: { type: 'doc', content: [{ type: 'macro', attrs: { name: 'detailssummary', params } }] } } }))).id as string
  const board = await reportPage('A board', { spaces: '@self', group: 'Status' })
  const imported = await reportPage('An imported report', { cql: 'label = "alpha" and space = currentSpace()' })

  const page = await login(browser, reader)
  await page.goto(`/pages/${board}`)
  const report = page.locator('[data-macro="detailssummary"]')
  const done = report.getByRole('region', { name: 'Erledigt' })
  await expect(done).toHaveAttribute('data-color', 'green')
  await expect(done.locator('.props-board-card')).toHaveCount(2)
  await expect(report.getByLabel('Move “Open to all” to')).toHaveCount(1)
  await expect(done.locator('.props-board-card', { hasText: 'Open to all' })).toHaveAttribute('draggable', 'true')
  await expect(report.getByLabel('Move “Only for its owner” to')).toHaveCount(0)
  await expect(done.locator('.props-board-card', { hasText: 'Only for its owner' })).toHaveAttribute('draggable', 'false')
  await page.context().close()

  // the settings show the labels and spaces of the query, and changing one keeps the other
  const editor = await ctx.newPage()
  await editor.goto(`/pages/${imported}`)
  const rows = editor.locator('[data-macro="detailssummary"] tr.table-row')
  await expect(rows).toHaveText([/Open to all/])
  await expect(editor.locator('.ProseMirror[contenteditable="true"]')).toBeVisible({ timeout: 20_000 })
  await editor.getByRole('button', { name: 'View settings' }).click()
  const settings = editor.getByRole('group', { name: 'View settings' })
  await settings.getByRole('button', { name: /^Pages/ }).click()
  const labels = settings.getByLabel('Pages with these labels')
  const allSpaces = settings.getByLabel('All spaces (not only this one)')
  await expect(labels).toHaveValue('alpha')
  await expect(allSpaces).not.toBeChecked()
  await allSpaces.check()
  await expect(rows).toHaveText([/In another space/, /Open to all/])
  await allSpaces.uncheck()
  await expect(rows).toHaveText([/Open to all/])
  await labels.fill('')
  await labels.press('Enter')
  await expect(rows).toHaveText([/Only for its owner/, /Open to all/])
  await ctx.close()
})

test('workspace accent colour and date format, and a space with its own colour', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim())
  await page.goto('/admin')
  await page.locator('#ws-accent').fill('#0e7c66')
  await page.locator('.card', { hasText: 'Look and dates' }).getByRole('button', { name: 'Save' }).click()
  await expect.poll(accent).toBe('#0e7c66')
  await page.locator('#ws-datefmt').selectOption('dd.mm.yyyy')
  await expect(page.locator('.card', { hasText: 'Look and dates' })).toContainText(/For example 05\.03\.\d{4}/)

  // a space's own colour wins inside it; its sidebar can leave out the blog
  const h = { 'content-type': 'application/json', 'x-wikicraft': '1' }
  await page.evaluate(async (headers) => {
    await fetch('/api/spaces/PRODUCT', { method: 'PATCH', headers, body: JSON.stringify({ look: { accentColor: '#aa3300', hideBlog: true } }) })
  }, h)
  await page.goto(pageUrl)
  await expect.poll(accent).toBe('#aa3300')
  await expect(page.locator('.sidebar').getByRole('link', { name: 'Blog' })).toHaveCount(0)
  await page.goto('/')
  await expect.poll(accent).toBe('#0e7c66')

  // a pale colour is darkened until text keeps AA contrast
  await page.evaluate(async (headers) => {
    await fetch('/api/admin/workspace', { method: 'PUT', headers, body: JSON.stringify({ accentColor: '#ffd400' }) })
  }, h)
  await page.goto('/')
  await expect.poll(accent).not.toBe('#0e7c66')
  const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze()
  expect(violations.map((v) => v.nodes.map((n) => n.target.join(' ')).join(', '))).toEqual([])

  await page.evaluate(async (headers) => {
    await fetch('/api/admin/workspace', { method: 'PUT', headers, body: JSON.stringify({ accentColor: '', dateFormat: 'auto' }) })
    await fetch('/api/spaces/PRODUCT', { method: 'PATCH', headers, body: JSON.stringify({ look: {} }) })
  }, h)
  await ctx.close()
})

test('a page saved as a template for every space, managed in Administration → Templates', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto(pageUrl)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByText('Save as template').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Name').fill('Release checklist')
  await dialog.getByLabel('Description').fill('Before every release')
  await dialog.getByLabel('Every space').check()
  await dialog.getByRole('button', { name: 'Save template' }).click()
  await expect(dialog).toHaveCount(0)
  await page.goto('/admin/templates')
  const row = page.locator('li', { hasText: 'Release checklist' })
  await expect(row).toContainText('Before every release')
  await row.getByRole('button', { name: 'Edit Release checklist' }).click()
  await page.getByLabel('Name').fill('Release checklist v2')
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('li', { hasText: 'Release checklist v2' })).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('button', { name: 'Delete Release checklist v2' }).click()
  await expect(page.getByText('None yet.')).toBeVisible()
  await ctx.close()
})

test('the high-contrast theme meets WCAG AAA contrast (7:1) on the main screens', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  await ctx.addInitScript(() => localStorage.setItem('wc-theme', 'contrast'))
  const page = await ctx.newPage()
  const colleague = await login(browser, FIONA)
  const problems: string[] = []
  for (const url of ['/', pageUrl, '/spaces', '/people', '/settings']) {
    await page.goto(url)
    if (url === pageUrl) {
      await expect(page.locator('.ProseMirror')).toContainText('iOS app', { timeout: 20_000 })
      await colleague.goto(pageUrl)
      // the colleague's presence arrives only once their editor has connected and synced: slow on a loaded CI runner.
      // Pages of earlier tests may still be open on this page, so Fiona can show up more than once.
      await expect(colleague.locator('.ProseMirror')).toContainText('iOS app', { timeout: 20_000 })
      await expect(page.locator('.presence-avatar').getByText('FF', { exact: true }).first()).toBeVisible({ timeout: 20_000 })
    } else await expect(page.locator('.sidebar')).toBeVisible()
    await page.waitForLoadState('networkidle').catch(() => {})
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('contrast')
    const { violations } = await new AxeBuilder({ page }).withRules(['color-contrast-enhanced']).analyze()
    for (const v of violations) {
      problems.push(`${url}: ${v.nodes.length} × ${v.id}\n${v.nodes.slice(0, 6).map((n) => `    ${n.target.join(' ')}: ${(n.failureSummary ?? '').split('\n').slice(1, 2).join(' ')}`).join('\n')}`)
    }
  }
  await colleague.context().close()
  await ctx.close()
  expect(problems.length, `contrast below 7:1:\n\n${problems.join('\n\n')}\n`).toBe(0)
})

test('main screens, admin pages and dialogs have no serious accessibility violations (axe, WCAG 2.2 AA)', async ({ browser }) => {
  const problems: string[] = []
  const audit = async (p: Page, name: string) => {
    await p.waitForLoadState('networkidle').catch(() => {})
    const { violations } = await new AxeBuilder({ page: p })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    for (const v of violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')) {
      const nodes = v.nodes.map((n) => `    ${n.target.join(' ')}\n      ${(n.failureSummary ?? '').replace(/\n/g, '\n      ')}`)
      problems.push(`${name}: [${v.impact}] ${v.id}: ${v.help}\n  ${v.helpUrl}\n${nodes.join('\n')}`)
    }
  }
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const admin = ['', '/spaces', '/users', '/groups', '/templates', '/import', '/webhooks', '/audit'].map((s) => `/admin${s}`)
  const space = ['details', 'permissions', 'links', 'archived', 'trash', 'export'].map((tab) => `/spaces/PRODUCT/settings?tab=${tab}`)
  for (const url of ['/', pageUrl, '/spaces', '/people', '/search?q=mobile', '/settings', ...admin, ...space]) {
    await page.goto(url)
    if (url === pageUrl) await expect(page.locator('.ProseMirror')).toContainText('iOS app', { timeout: 20_000 })
    else await expect(page.locator('.sidebar')).toBeVisible()
    await audit(page, url)
  }

  // dialogs and menus: named, focus moves in and comes back, menu entries work from the keyboard
  const focusInDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'))
  await page.goto(pageUrl)
  await expect(page.locator('.ProseMirror')).toContainText('iOS app', { timeout: 20_000 })
  const share = page.getByRole('button', { name: 'Share', exact: true })
  await share.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(await focusInDialog()).toBe(true)
  await audit(page, 'share dialog')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(share).toBeFocused()
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await audit(page, 'page menu')
  await page.getByRole('button', { name: 'Restrictions', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(await focusInDialog()).toBe(true)
  await audit(page, 'restrictions dialog')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('dialog', { name: 'Search' })).toBeVisible()
  await audit(page, 'search palette')
  await page.keyboard.press('Escape')
  await page.goto('/spaces')
  await page.getByRole('button', { name: 'Create space' }).first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await audit(page, 'create space dialog')
  await ctx.close()
  const anon = await browser.newContext()
  const login = await anon.newPage()
  await login.goto('/login')
  await expect(login.getByRole('button', { name: 'Log in' })).toBeVisible()
  await audit(login, '/login')
  await anon.close()
  expect(problems.length, `accessibility violations:\n\n${problems.join('\n\n')}\n`).toBe(0)
})

test('the cells of a row in the tables of people end on one line', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  const uneven = () =>
    page.locator('table.list tbody tr').evaluateAll((rows) =>
      rows.filter((r) => new Set([...r.children].map((c) => Math.round(c.getBoundingClientRect().bottom))).size > 1).map((r) => r.textContent))
  await page.goto('/spaces/PRODUCT/settings?tab=permissions')
  await expect(page.locator('table.list tr', { hasText: OWNER.name })).toBeVisible()
  expect.soft(await uneven()).toEqual([])
  await page.goto('/admin/users')
  await expect(page.locator('table.list tr', { hasText: OWNER.name })).toBeVisible()
  expect.soft(await uneven()).toEqual([])
  await page.goto('/admin/spaces')
  const pick = page.getByLabel('Added to every new space')
  await pick.selectOption({ label: OWNER.name })
  await pick.locator('..').getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByLabel(`Role of ${OWNER.name}`)).toBeVisible()
  expect.soft(await uneven()).toEqual([])
  await ctx.close()
})

test('an invitation that was not accepted can be cancelled', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState })
  const page = await ctx.newPage()
  await page.goto('/admin/users')
  await page.getByRole('button', { name: 'Invite / add user' }).click()
  await page.getByLabel('E-mail', { exact: true }).fill('typo@e2e.test')
  await page.getByRole('button', { name: 'Send invitation' }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  const row = page.locator('table.list tr', { hasText: 'typo@e2e.test' })
  page.once('dialog', (d) => d.dismiss())
  await row.getByRole('button', { name: 'Cancel invitation' }).click()
  await expect(row).toBeVisible()
  page.once('dialog', (d) => {
    expect(d.message()).toContain('typo@e2e.test')
    void d.accept()
  })
  await row.getByRole('button', { name: 'Cancel invitation' }).click()
  await expect(row).toHaveCount(0)
  await ctx.close()
})

test('German defaults to Du, with Sie available as a saved language', async ({ browser }) => {
  const ctx = await browser.newContext({ storageState: ownerState, locale: 'de-DE' })
  const page = await ctx.newPage()
  const heading = page.getByRole('heading', { level: 1 })
  await page.goto('/')
  await expect(heading).toHaveText('Schön, dich zu sehen, Olivia')

  await page.goto('/settings')
  const language = page.locator('#language')
  await expect(language.locator('option[value="de"]')).toHaveText('Deutsch (Du)')
  await expect(language.locator('option[value="de-x-sie"]')).toHaveText('Deutsch (Sie)')
  const reloaded = page.waitForEvent('load')
  await language.selectOption('de-x-sie')
  await reloaded
  await expect(language).toHaveValue('de-x-sie')
  await ctx.close()

  // A fresh browser without a remembered language still reads the saved profile choice.
  const fresh = await browser.newContext({ storageState: ownerState, locale: 'de-DE' })
  const home = await fresh.newPage()
  await home.goto('/')
  await expect(home.getByRole('heading', { level: 1 })).toHaveText('Schön, Sie zu sehen, Olivia')
  await expect(home.locator('html')).toHaveAttribute('lang', 'de')
  await fresh.close()
})
