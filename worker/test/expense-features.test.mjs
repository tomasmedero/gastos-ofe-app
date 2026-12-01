import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import worker, { generateRecurringExpenses, runReminders } from '../src/index.ts'

function database(t) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
    sqlite.exec(readFileSync(new URL('../migrations/' + name, import.meta.url), 'utf8'))
  }
  return {
    prepare(sql) {
      const query = sqlite.prepare(sql)
      function statement(args) {
        return {
          bind: (...values) => statement(values),
          async first() { return query.get(...args) ?? null },
          async all() { return { results: query.all(...args) } },
          async run() { return { meta: query.run(...args) } },
          async batchResult() {
            return sql.trimStart().startsWith('SELECT') ? this.all() : this.run()
          },
        }
      }
      return statement([])
    },
    async batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const statement of statements) results.push(await statement.batchResult())
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  }
}

test('the estimate migration preserves existing payments, reminders and their foreign key', () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    const migrations = new URL('../migrations/', import.meta.url)
    for (const name of readdirSync(migrations).sort().filter(name => name < '0005')) {
      sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'))
    }
    sqlite.exec(`
      INSERT INTO expenses (id, person, description, cents, due_date, status, created_at, paid_at)
      VALUES ('old', 'Ofelia', 'Luz anterior', 1200, '2026-10-10', 'paid', '2026-10-01', '2026-10-10');
      INSERT INTO reminders (expense_id, due_date, days_before, status, sent_at)
      VALUES ('old', '2026-10-10', 1, 'sent', '2026-10-09');
    `)
    sqlite.exec(readFileSync(new URL('0005_estimated_expenses.sql', migrations), 'utf8'))
    assert.equal(sqlite.prepare('SELECT cents FROM expenses WHERE id = ?').get('old').cents, 1200)
    assert.equal(sqlite.prepare('SELECT status FROM reminders WHERE expense_id = ?').get('old').status, 'sent')
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), [])
    sqlite.exec("DELETE FROM expenses WHERE id = 'old'")
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS total FROM reminders').get().total, 0)
  } finally {
    sqlite.close()
  }
})

function setup(t) {
  const env = {
    DB: database(t), APP_TOKEN: 'local-test-key', ALLOWED_ORIGINS: '',
    GMAIL_FROM: 'sender@example.test', GMAIL_CLIENT_ID: 'client',
    GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'refresh',
  }
  const request = (method, path = '', body) => worker.fetch(new Request('https://api.example.test/api/expenses' + path, {
    method, headers: { authorization: 'Bearer local-test-key' }, body: body && JSON.stringify(body),
  }), env)
  const create = async fields => {
    const response = await request('POST', '', { person: 'Ofelia', description: 'Internet', cents: 1200, ...fields })
    assert.equal(response.status, 201)
    return response.json()
  }
  return { env, request, create }
}

test('monthly expenses clamp February, keep the original day and only generate once', async t => {
  const { env, request, create } = setup(t)
  await create({ monthly: true, dueDate: '2026-01-31' })
  const january = new Date('2026-01-31T14:00:00Z')
  await generateRecurringExpenses(env, january)
  await generateRecurringExpenses(env, january)
  await generateRecurringExpenses(env, new Date('2026-02-28T14:00:00Z'))
  const items = await (await request('GET')).json()
  assert.deepEqual(items.map(item => item.dueDate).sort(), ['2026-01-31', '2026-02-28', '2026-03-31'])
  const active = items.filter(item => item.monthly)
  assert.equal(active.length, 1)
  assert.equal(active[0].dueDate, '2026-03-31')
  assert.equal((await request('PATCH', '/' + active[0].id + '/stop-repeating')).status, 200)
  await generateRecurringExpenses(env, new Date('2026-03-31T14:00:00Z'))
  assert.equal((await (await request('GET')).json()).length, 3)
})

test('a failed reminder can recover and undoing a payment preserves sent reminders', async t => {
  const { env, request, create } = setup(t)
  const expense = await create({ dueDate: '2026-10-10', email: 'recipient@example.test' })
  let sendCalls = 0
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('oauth2.googleapis.com')) return Response.json({ access_token: 'stub' })
    sendCalls++
    return new Response('test', { status: sendCalls === 1 ? 503 : 200 })
  })
  await runReminders(env, new Date('2026-10-10T14:00:00Z'))
  const [failed] = await (await request('GET')).json()
  assert.equal(failed.reminders.find(reminder => reminder.daysBefore === 0).status, 'failed')
  await runReminders(env, new Date('2026-10-10T15:00:00Z'))
  const paid = await (await request('PATCH', '/' + expense.id + '/pay')).json()
  assert.equal(paid.status, 'paid')
  assert.equal(paid.reminders.find(reminder => reminder.daysBefore === 0).status, 'sent')
  const reopened = await (await request('PATCH', '/' + expense.id + '/unpay')).json()
  assert.equal(reopened.status, 'pending')
  assert.equal(reopened.paidAt, null)
  await runReminders(env, new Date('2026-10-10T16:00:00Z'))
  assert.equal(sendCalls, 2)
})

test('variable monthly expenses wait for payment, then create only the next estimate', async t => {
  const { env, request, create } = setup(t)
  const fields = { person: 'Ofelia', description: 'Luz', cents: null, dueDate: null, estimatedDate: '2026-10-31', monthly: true, email: 'recipient@example.test' }
  const expense = await create(fields)
  const path = '/' + expense.id
  assert.equal(expense.cents, null)
  assert.equal(expense.dueDate, null)
  assert.equal(expense.reminders[0].date, '2026-10-29')
  await generateRecurringExpenses(env, new Date('2026-11-03T14:00:00Z'))
  assert.equal((await (await request('GET')).json()).length, 1)
  assert.equal((await request('PATCH', path + '/pay')).status, 400)

  let sentMessage
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com')) return Response.json({ access_token: 'stub' })
    const mime = Buffer.from(JSON.parse(init.body).raw, 'base64url').toString()
    const plainBody = mime.match(/Content-Type: text\/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]+?)\r\n--/)[1]
    sentMessage = Buffer.from(plainBody, 'base64').toString()
    return Response.json({ id: 'stub-message' })
  })
  await runReminders(env, new Date('2026-10-29T14:00:00Z'))
  assert.match(sentMessage, /Se acerca la fecha estimada/)
  assert.match(sentMessage, /Completá el importe y la fecha de vencimiento/)
  assert.equal((await request('PATCH', path, { ...fields, cents: 1200, dueDate: '2026-10-30' })).status, 200)
  const paidResponse = await request('PATCH', path + '/pay')
  assert.equal(paidResponse.status, 200)
  const paid = await paidResponse.json()
  assert.equal(paid.nextExpense.estimatedDate, '2026-11-30')
  assert.equal(paid.nextExpense.cents, null)
  assert.equal(paid.nextExpense.dueDate, null)
  assert.equal(paid.nextExpense.monthly, true)
  assert.equal(paid.nextExpense.email, fields.email)
  assert.equal((await request('PATCH', path + '/unpay')).status, 200)
  assert.equal((await request('PATCH', path + '/pay')).status, 200)
  assert.equal((await (await request('GET')).json()).length, 2)
})
