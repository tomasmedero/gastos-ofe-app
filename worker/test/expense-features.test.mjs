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
