import { query, withTransaction } from '../db.js'
import {
  toDbCategory,
  toFeCategory,
  toDbSubStage,
  toFeSubStage,
  toDbStatus,
  toFeStatus,
  toDbPaymentMode,
  toFePaymentMode,
  toDbDocumentType,
  toFeDocumentType,
  resolveDocumentType,
} from '../lib/keys.js'
import { calculateExpectedSubsidy, getCategoryStatus, parseCapacityKW } from '../lib/status.js'
import {
  isRetiredSubStage,
  loanReceivedFromExtra,
  markPmWaitingOnInstallation,
  queueOpenStage,
  resolveCategoryPipeline,
  STAGE_QUEUE_KEYS,
  stageChangeLock,
} from '../lib/pipeline.js'
import { hasFeature } from '../lib/features.js'
import { HttpError } from '../middleware/error.js'

function toDateStr(value) {
  if (!value) return null
  if (typeof value === 'string') return value.slice(0, 10)
  try {
    return new Date(value).toISOString().slice(0, 10)
  } catch {
    return null
  }
}

let categoryDefsCache = null

export async function loadCategoryDefs() {
  if (categoryDefsCache) return categoryDefsCache
  const { rows: allRows } = await query(
    `select c.category, c.label as category_label, c.owner_team, c.is_optional,
            c.sort_order as category_order, s.sub_stage_key, s.label as stage_label,
            s.sort_order as stage_order, s.options
     from category_definitions c
     join stage_definitions s on s.category = c.category
     order by c.sort_order, s.sort_order`
  )
  // Retired steps are dropped here, so every screen, count and rule ignores them.
  const rows = allRows.filter((row) => !isRetiredSubStage(row.category, row.sub_stage_key))

  const categories = [...new Map(rows.map((row) => [row.category, row])).values()]
  categoryDefsCache = categories.map((c) => ({
    key: toFeCategory(c.category),
    dbKey: c.category,
    label: c.category_label,
    owner: c.owner_team === 'Installation' ? 'Installation team' : c.owner_team,
    optional: c.is_optional,
    subStages: rows
      .filter((s) => s.category === c.category)
      .map((s) => ({
        key: toFeSubStage(s.sub_stage_key),
        dbKey: s.sub_stage_key,
        label: s.stage_label,
        sortOrder: s.stage_order,
        options: (s.options || []).map(toFeStatus),
        dbOptions: s.options || [],
      })),
  }))
  return categoryDefsCache
}

function mapCustomerRow(row) {
  return {
    id: row.id,
    name: row.name,
    firstName: row.first_name || '',
    middleName: row.middle_name || '',
    lastName: row.last_name || '',
    consumerNumber: row.consumer_number,
    mobile: row.mobile,
    email: row.email || '',
    address: row.address || '',
    village: row.village || '',
    taluka: row.taluka || '',
    district: row.district || '',
    pin: row.pin || '',
    electricityConnectionNo: row.electricity_connection_no || '',
    solarCapacity: row.solar_capacity_kw != null ? `${row.solar_capacity_kw} kW` : '',
    solarCapacityKw: row.solar_capacity_kw != null ? Number(row.solar_capacity_kw) : null,
    solarModule: row.solar_module || '',
    inverter: row.inverter || '',
    totalDue: row.total_due != null ? Number(row.total_due) : 0,
    subsidyAmount: row.subsidy_amount != null ? Number(row.subsidy_amount) : null,
    subsidyReceivedDate: row.subsidy_received_date || null,
    overallStatus: toFeStatus(row.overall_status),
    isActive: row.is_active !== false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function buildCategoriesPayload(customerId, defs) {
  const [catRows, stageRows] = await Promise.all([
    query(`select * from customer_categories where customer_id = $1`, [customerId]),
    query(`select * from customer_sub_stages where customer_id = $1`, [customerId]),
  ])

  const categories = {}
  const categoryUpdatedAt = {}
  const categoryNotes = {}
  const categoryStatuses = {}

  for (const def of defs) {
    const cat = catRows.rows.find((r) => r.category === def.dbKey)
    if (!cat) {
      categories[def.key] = null
      categoryStatuses[def.key] = 'Not applicable'
      continue
    }

    const values = {}
    for (const sub of def.subStages) {
      const row = stageRows.rows.find(
        (s) => s.category === def.dbKey && s.sub_stage_key === sub.dbKey
      )
      values[sub.key] = toFeStatus(row?.value ?? sub.options[0])
      values[`${sub.key}Date`] = toDateStr(row?.stage_date)
    }

    if (cat.rejection_reason) values.rejectionReason = cat.rejection_reason
    if (cat.extra && typeof cat.extra === 'object') {
      if (cat.extra.bank_name != null) values.bankName = cat.extra.bank_name
      if (cat.extra.loan_amount != null) values.loanAmount = cat.extra.loan_amount
      if (cat.extra.amount_received != null) values.amountReceived = cat.extra.amount_received
      if (cat.extra.received_date != null) values.receivedDate = cat.extra.received_date
      if (cat.extra.installment1_amount != null) {
        values.installment1Amount = cat.extra.installment1_amount
      }
      if (cat.extra.installment1_date != null) {
        values.installment1Date = cat.extra.installment1_date
      }
      if (cat.extra.installment2_amount != null) {
        values.installment2Amount = cat.extra.installment2_amount
      }
      if (cat.extra.installment2_date != null) {
        values.installment2Date = cat.extra.installment2_date
      }
    }

    categories[def.key] = values
    categoryUpdatedAt[def.key] = cat.updated_at
    if (cat.notes) categoryNotes[def.key] = cat.notes
    categoryStatuses[def.key] = getCategoryStatus(def.subStages, values, def.key)
  }

  return { categories, categoryUpdatedAt, categoryNotes, categoryStatuses }
}

function buildWorkflowCustomer(row, catPayload, defs) {
  const base = mapCustomerRow(row)
  const closureBlockers = categoryClosureBlockers(defs, catPayload)
  return {
    ...base,
    ...catPayload,
    closureReady: closureBlockers.length === 0,
    closureBlockers,
    expectedSubsidy: calculateExpectedSubsidy(base.solarCapacityKw),
  }
}

function categoryClosureBlockers(defs, catPayload) {
  return defs
    .filter((def) => def.key !== 'closure')
    .filter((def) => !def.optional || Boolean(catPayload.categories[def.key]))
    .filter((def) => catPayload.categoryStatuses[def.key] !== 'Completed')
    .map((def) => `${def.label} (${catPayload.categoryStatuses[def.key] || 'Pending'})`)
}

// Optional categories are stored as null when the customer never enabled them,
// and older finance rows predate the two-installment fields, so accept both.
function financeReceivedFromValues(values) {
  if (!values || typeof values !== 'object') return 0
  const installmentTotal =
    Number(values.installment1Amount || 0) + Number(values.installment2Amount || 0)
  return installmentTotal || Number(values.amountReceived || 0)
}

function paymentClosureBlocker(totalDue, totalReceived) {
  const pending = Math.max(0, Number(totalDue || 0) - Number(totalReceived || 0))
  return pending > 0 ? `Payment pending ₹${pending.toLocaleString('en-IN')}` : null
}

export async function getCustomerById(id) {
  const { rows } = await query(`select * from customers where id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'Customer not found')

  const defs = await loadCategoryDefs()
  const catPayload = await buildCategoriesPayload(id, defs)
  const [docs, payments] = await Promise.all([
    query(
      `select id, doc_type, custom_name, file_name, file_url, storage_path, uploaded_at from documents
       where customer_id = $1 order by uploaded_at desc`,
      [id]
    ),
    query(
      `select id, amount, mode, paid_on, created_at from payments
       where customer_id = $1 order by paid_on desc, created_at desc`,
      [id]
    ),
  ])
  const paymentRows = payments.rows.map((p) => ({
    id: p.id,
    amount: Number(p.amount),
    mode: toFePaymentMode(p.mode),
    date: p.paid_on,
    createdAt: p.created_at,
  }))
  const normalPayments = paymentRows.reduce((sum, payment) => sum + payment.amount, 0)
  const totalReceived =
    normalPayments + financeReceivedFromValues(catPayload.categories.finance)
  const paymentBlocker = paymentClosureBlocker(rows[0].total_due, totalReceived)
  const workflow = buildWorkflowCustomer(rows[0], catPayload, defs)
  if (paymentBlocker) workflow.closureBlockers.push(paymentBlocker)
  workflow.closureReady = workflow.closureBlockers.length === 0

  return {
    ...workflow,
    documents: docs.rows.map((d) => ({
      id: d.id,
      type: d.custom_name || toFeDocumentType(d.doc_type),
      customName: d.custom_name || null,
      fileName: d.file_name,
      fileUrl: d.file_url,
      storagePath: d.storage_path,
      uploadedAt: d.uploaded_at,
    })),
    payments: paymentRows,
  }
}

async function loadPipelineSnapshot() {
  const allDefs = await loadCategoryDefs()
  const defs = allDefs
    .filter((def) => STAGE_QUEUE_KEYS.includes(def.key))
    .sort((a, b) => STAGE_QUEUE_KEYS.indexOf(a.key) - STAGE_QUEUE_KEYS.indexOf(b.key))
  const dbCategories = allDefs.map((def) => def.dbKey)
  const [customerResult, stageResult, paymentResult, categoryResult] = await Promise.all([
    query(`select * from customers where is_active = true order by created_at desc, id desc`),
    query(
      `select css.customer_id, css.category, css.sub_stage_key, css.value, css.stage_date
       from customer_sub_stages css
       join customers c on c.id = css.customer_id
       where c.is_active = true and css.category = any($1::category_key[])`,
      [dbCategories]
    ),
    query(
      `select p.customer_id, coalesce(sum(p.amount), 0)::numeric as total
       from payments p
       join customers c on c.id = p.customer_id
       where c.is_active = true
       group by p.customer_id`
    ),
    query(
      `select cc.customer_id, cc.category, cc.extra
       from customer_categories cc
       join customers c on c.id = cc.customer_id
       where c.is_active = true`
    ),
  ])

  const stagesByCustomer = new Map()
  for (const row of stageResult.rows) {
    if (!stagesByCustomer.has(row.customer_id)) stagesByCustomer.set(row.customer_id, [])
    stagesByCustomer.get(row.customer_id).push(row)
  }
  const paymentsByCustomer = new Map(
    paymentResult.rows.map((row) => [row.customer_id, Number(row.total || 0)])
  )
  const categoriesByCustomer = new Map()
  for (const row of categoryResult.rows) {
    if (!categoriesByCustomer.has(row.customer_id)) {
      categoriesByCustomer.set(row.customer_id, new Map())
    }
    categoriesByCustomer.get(row.customer_id).set(row.category, row.extra || {})
  }

  const customers = customerResult.rows.map((row) => {
    const stageRows = stagesByCustomer.get(row.id) || []
    const customerCategories = categoriesByCustomer.get(row.id) || new Map()
    const pipeline = {}
    for (const def of allDefs) {
      const values = {}
      for (const stage of def.subStages) {
        const saved = stageRows.find(
          (item) => item.category === def.dbKey && item.sub_stage_key === stage.dbKey
        )
        values[stage.key] = toFeStatus(saved?.value ?? stage.options[0])
        values[`${stage.key}Date`] = toDateStr(saved?.stage_date)
      }
      pipeline[def.key] = resolveCategoryPipeline(def, values)
    }
    markPmWaitingOnInstallation(pipeline)

    const totalDue = Number(row.total_due || 0)
    const normalPayments = paymentsByCustomer.get(row.id) || 0
    const loanReceived = loanReceivedFromExtra(customerCategories.get('finance'))
    const totalReceived = normalPayments + loanReceived
    pipeline.payments = {
      totalDue,
      totalReceived,
      pendingAmount: Math.max(0, totalDue - totalReceived),
    }
    const closureReasons = allDefs
      .filter((def) => def.key !== 'closure')
      .filter((def) => !def.optional || customerCategories.has(def.dbKey))
      .filter((def) => !pipeline[def.key].complete)
      .map((def) => {
        const open = pipeline[def.key].openStage
        return open ? `${def.label}: ${open.label}` : `${def.label}: not completed`
      })
    if (pipeline.payments.pendingAmount > 0) {
      closureReasons.push(
        `Payment pending ₹${pipeline.payments.pendingAmount.toLocaleString('en-IN')}`
      )
    }
    pipeline.closureEligibility = {
      ready: closureReasons.length === 0,
      reasons: closureReasons,
      closed: pipeline.closure?.complete || false,
    }

    return { row, pipeline }
  })

  return { defs, customers }
}

function publicStage(stage) {
  if (!stage) return null
  return {
    key: stage.key,
    label: stage.label,
    value: stage.value,
    date: stage.date,
  }
}

export async function getPipelineQueueSummary({ includePayments = true } = {}) {
  const snapshot = await loadPipelineSnapshot()
  const queues = snapshot.defs.map((def) => {
    const buckets = def.subStages.map((stage) => ({
      key: stage.key,
      label: stage.label,
      sortOrder: stage.sortOrder,
      count: 0,
    }))
    for (const customer of snapshot.customers) {
      const open = queueOpenStage(customer.pipeline[def.key])
      if (!open) continue
      const bucket = buckets.find((item) => item.key === open.key)
      if (bucket) bucket.count += 1
    }
    return {
      key: def.key,
      label: def.label,
      type: 'stage',
      pendingCount: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
      subStages: buckets,
    }
  })

  if (includePayments) {
    const pending = snapshot.customers.filter(
      (customer) => customer.pipeline.payments.pendingAmount > 0
    )
    queues.push({
      key: 'payments',
      label: 'Pending payments',
      type: 'payments',
      pendingCount: pending.length,
      pendingAmount: pending.reduce(
        (sum, customer) => sum + customer.pipeline.payments.pendingAmount,
        0
      ),
    })
  }
  const closurePending = snapshot.customers.filter(
    (customer) => !customer.pipeline.closureEligibility.closed
  )
  queues.push({
    key: 'closure',
    label: 'Closure pending',
    type: 'closure',
    pendingCount: closurePending.length,
  })
  return queues
}

async function listPipelineCustomers(search, page, pageSize, filters) {
  const safePage = Math.max(1, Number(page) || 1)
  const safePageSize = Math.min(100, Math.max(5, Number(pageSize) || 10))
  const snapshot = await loadPipelineSnapshot()
  const queue = filters.queue
  const requestedStage = filters.subStage || ''
  const definition = snapshot.defs.find((def) => def.key === queue)
  if (!['payments', 'closure'].includes(queue) && !definition) {
    throw new HttpError(400, 'Unknown pipeline queue')
  }
  if (
    requestedStage &&
    !definition?.subStages.some(
      (stage) => stage.key === requestedStage || stage.dbKey === requestedStage
    )
  ) {
    throw new HttpError(400, 'Unknown sub-stage for this pipeline queue')
  }

  const normalizedSearch = String(search || '').trim().toLowerCase()
  const compactSearch = normalizedSearch.replace(/\s/g, '')
  let matches = snapshot.customers.filter((customer) => {
    if (normalizedSearch) {
      const row = customer.row
      const haystack = `${row.name} ${row.consumer_number} ${row.mobile}`.toLowerCase()
      const mobile = String(row.mobile || '').replace(/\s/g, '')
      if (!haystack.includes(normalizedSearch) && !mobile.includes(compactSearch)) return false
    }
    if (queue === 'payments') {
      if (customer.pipeline.payments.pendingAmount <= 0) return false
    } else if (queue === 'closure') {
      if (customer.pipeline.closureEligibility.closed) return false
    } else {
      const open = queueOpenStage(customer.pipeline[queue])
      if (!open) return false
      if (requestedStage && open.key !== requestedStage && open.dbKey !== requestedStage) {
        return false
      }
    }
    if (filters.status === 'Inactive') return false
    if (filters.status && filters.status !== 'all') {
      return toFeStatus(customer.row.overall_status) === filters.status
    }
    return true
  })

  const total = matches.length
  const offset = (safePage - 1) * safePageSize
  matches = matches.slice(offset, offset + safePageSize)
  return {
    customers: matches.map(({ row, pipeline }) => {
      const queueData =
        queue === 'payments'
          ? { queue, ...pipeline.payments }
          : queue === 'closure'
            ? {
                queue,
                ready: pipeline.closureEligibility.ready,
                pendingReasons: pipeline.closureEligibility.reasons,
              }
            : {
              queue,
              openSubStage: publicStage(pipeline[queue].openStage),
              lastCompletedSubStage: publicStage(
                pipeline[queue].lastCompletedStage
              ),
              outOfSequence: pipeline[queue].outOfSequence,
            }
      return { ...mapCustomerRow(row), pipeline: queueData }
    }),
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / safePageSize)),
    },
  }
}

export async function listCustomers(search, page = 1, pageSize = 10, filters = {}) {
  if (filters.queue) {
    return listPipelineCustomers(search, page, pageSize, filters)
  }
  const safePage = Math.max(1, Number(page) || 1)
  const safePageSize = Math.min(100, Math.max(5, Number(pageSize) || 10))
  const offset = (safePage - 1) * safePageSize
  const params = []
  const clauses = []
  if (search?.trim()) {
    params.push(`%${search.trim().toLowerCase()}%`)
    params.push(search.trim().replace(/\s/g, ''))
    clauses.push(`(lower(name) like $1
      or lower(consumer_number) like $1
      or replace(mobile, ' ', '') like $2)`)
  }
  if (filters.status === 'Inactive') {
    clauses.push('is_active = false')
  } else if (filters.status === 'all') {
    clauses.push('is_active = true')
  } else if (filters.status) {
    clauses.push('is_active = true')
    params.push(toDbStatus(filters.status))
    clauses.push(`overall_status = $${params.length}`)
  }
  const where = clauses.length ? `where ${clauses.join(' and ')}` : ''
  const limitParam = params.length + 1
  const offsetParam = params.length + 2
  params.push(safePageSize, offset)
  const { rows } = await query(
    `select *, count(*) over()::int as total_count
     from customers
     ${where}
     order by created_at desc, id desc
     limit $${limitParam} offset $${offsetParam}`,
    params
  )
  const total = rows[0]?.total_count || 0
  return {
    customers: rows.map(mapCustomerRow),
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / safePageSize)),
    },
  }
}

export async function quickLookup(q) {
  const queryText = (q || '').trim()
  if (!queryText) return null
  const mobile = queryText.replace(/\s/g, '')
  const { rows } = await query(
    `select * from customers
     where lower(consumer_number) = lower($1)
        or replace(mobile, ' ', '') = $2
     limit 1`,
    [queryText, mobile]
  )
  if (!rows[0]) return null
  return getCustomerById(rows[0].id)
}

async function ensureDefaultCategories(
  client,
  customerId,
  { enableNameChange = false, enableFinance = false },
  userId
) {
  const defs = await loadCategoryDefs()
  for (const def of defs) {
    if (def.key === 'nameChange' && !enableNameChange) continue
    if (def.key === 'finance' && !enableFinance) continue
    if (def.optional && !['nameChange', 'finance'].includes(def.key)) continue

    await client.query(
      `insert into customer_categories (customer_id, category, updated_by)
       values ($1, $2, $3)
       on conflict (customer_id, category) do nothing`,
      [customerId, def.dbKey, userId]
    )

    for (const sub of def.subStages) {
      const defaultValue = toDbStatus(sub.options[0])
      await client.query(
        `insert into customer_sub_stages (customer_id, category, sub_stage_key, value, updated_by)
         values ($1, $2, $3, $4, $5)
         on conflict (customer_id, category, sub_stage_key) do nothing`,
        [customerId, def.dbKey, sub.dbKey, defaultValue, userId]
      )
    }
  }
}

export async function createCustomer(payload, user) {
  const capacity = parseCapacityKW(payload.solarCapacity || payload.solarCapacityKw)
  const enableNameChange = Boolean(payload.enableNameChange)
  const enableFinance = Boolean(payload.enableFinance)
  const firstName = payload.firstName.trim()
  const middleName = (payload.middleName || '').trim()
  const lastName = payload.lastName.trim()
  const fullName = [firstName, middleName, lastName].filter(Boolean).join(' ')

  const customerId = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `insert into customers (
         first_name, middle_name, last_name, name,
         consumer_number, mobile, email, address, village, taluka, district, pin,
         electricity_connection_no, solar_capacity_kw, solar_module, inverter, total_due,
         overall_status, created_by
       ) values (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'New',$18
       ) returning id`,
      [
        firstName,
        middleName || null,
        lastName,
        fullName,
        payload.consumerNumber.trim(),
        payload.mobile.trim(),
        payload.email || null,
        payload.address || null,
        payload.village || null,
        payload.taluka || null,
        payload.district || null,
        payload.pin || null,
        payload.electricityConnectionNo || null,
        capacity || null,
        payload.solarModule || null,
        payload.inverter || null,
        payload.totalDue != null ? Number(payload.totalDue) : 150000,
        user.id,
      ]
    )
    const id = rows[0].id
    await ensureDefaultCategories(client, id, { enableNameChange, enableFinance }, user.id)
    return id
  })

  return getCustomerById(customerId)
}

export async function updateCustomer(customerId, payload, user) {
  const firstName = payload.firstName.trim()
  const middleName = (payload.middleName || '').trim()
  const lastName = payload.lastName.trim()
  const fullName = [firstName, middleName, lastName].filter(Boolean).join(' ')
  const capacity = parseCapacityKW(payload.solarCapacity || payload.solarCapacityKw)
  const { rows } = await query(
    `update customers
     set first_name = $2, middle_name = $3, last_name = $4, name = $5,
         consumer_number = $6, mobile = $7, email = $8, address = $9,
         village = $10, taluka = $11, district = $12, pin = $13,
         electricity_connection_no = $14, solar_capacity_kw = $15,
         solar_module = $16, inverter = $17, total_due = $18, updated_at = now()
     where id = $1
     returning id`,
    [
      customerId,
      firstName,
      middleName || null,
      lastName,
      fullName,
      payload.consumerNumber.trim(),
      payload.mobile.trim(),
      payload.email || null,
      payload.address,
      payload.village,
      payload.taluka,
      payload.district,
      payload.pin,
      payload.electricityConnectionNo,
      capacity,
      payload.solarModule,
      payload.inverter,
      Number(payload.totalDue),
    ]
  )
  if (!rows[0]) throw new HttpError(404, 'Customer not found')
  return getCustomerById(customerId)
}

export async function updateOverallStatus(customerId, overallStatus, user) {
  const dbStatus = toDbStatus(overallStatus)
  await query(
    `update customers set overall_status = $1 where id = $2`,
    [dbStatus, customerId]
  )
  return getCustomerById(customerId)
}

function normalizeFinanceExtra(extra, beforeValues) {
  const hasInstallmentInput = [
    'installment1Amount',
    'installment1Date',
    'installment2Amount',
    'installment2Date',
  ].some((key) => Object.prototype.hasOwnProperty.call(extra, key))

  // Keep an older deployed frontend safe during a rolling deployment.
  if (!hasInstallmentInput && Object.prototype.hasOwnProperty.call(extra, 'amountReceived')) {
    extra = {
      ...extra,
      installment1Amount: extra.amountReceived,
      installment1Date: extra.receivedDate ?? beforeValues.installment1Date ?? null,
    }
  }

  const submittedOrExisting = (key, fallback = null) =>
    Object.prototype.hasOwnProperty.call(extra, key) ? extra[key] : beforeValues[key] ?? fallback
  const amount1 = Number(submittedOrExisting('installment1Amount', 0) || 0)
  const amount2 = Number(submittedOrExisting('installment2Amount', 0) || 0)
  const date1 = submittedOrExisting('installment1Date')
  const date2 = submittedOrExisting('installment2Date')
  const loanAmount = Number(submittedOrExisting('loanAmount', 0) || 0)

  if (amount1 > 0 && !date1) {
    throw new HttpError(400, 'First installment date is required when an amount is entered')
  }
  if (amount2 > 0 && !date2) {
    throw new HttpError(400, 'Second installment date is required when an amount is entered')
  }
  if (loanAmount > 0 && amount1 + amount2 > loanAmount) {
    throw new HttpError(400, 'Loan installments cannot exceed the sanctioned loan amount')
  }

  return {
    ...extra,
    installment1Amount: amount1 || null,
    installment1Date: date1,
    installment2Amount: amount2 || null,
    installment2Date: date2,
    // Preserve old clients/reports by maintaining their aggregate keys.
    amountReceived: amount1 + amount2,
    receivedDate: amount2 > 0 ? date2 : amount1 > 0 ? date1 : null,
  }
}

export async function saveCategory(customerId, categoryKey, payload, user) {
  const customerState = await query(
    `select * from customers where id = $1`,
    [customerId]
  )
  if (!customerState.rows[0]) throw new HttpError(404, 'Customer not found')
  if (!customerState.rows[0].is_active) {
    throw new HttpError(409, 'Reactivate this customer before updating pipeline stages')
  }

  const defs = await loadCategoryDefs()
  const def = defs.find((d) => d.key === categoryKey || d.dbKey === categoryKey)
  if (!def) throw new HttpError(404, 'Unknown category')

  const subStages = Array.isArray(payload.subStages) ? payload.subStages : []
  const rejectionReason = payload.rejectionReason
  const notes = payload.notes
  let extra = payload.extra || {}

  for (const item of subStages) {
    const sub = def.subStages.find((s) => s.key === item.key || s.dbKey === item.key)
    if (!sub) throw new HttpError(400, `Unknown sub-stage: ${item.key}`)
    const feValue = toFeStatus(item.value)
    if (!sub.options.includes(feValue) && !sub.dbOptions.includes(item.value)) {
      throw new HttpError(400, `Invalid status "${item.value}" for ${sub.label}`, {
        allowed: sub.options,
      })
    }
    if (toDbStatus(feValue) === 'Rejected' && !(rejectionReason || '').trim()) {
      throw new HttpError(400, 'Rejection reason is required when status is Rejected')
    }
  }

  await query(
    `insert into customer_categories (customer_id, category, updated_by)
     values ($1, $2, $3)
     on conflict (customer_id, category) do nothing`,
    [customerId, def.dbKey, user.id]
  )

  const before = await buildCategoriesPayload(customerId, defs)
  const closesProject =
    def.key === 'closure' &&
    subStages.some(
      (item) =>
        (item.key === 'projectClosed' || item.key === 'project_closed') &&
        toFeStatus(item.value) === 'Yes'
    )

  if (closesProject) {
    const blockers = categoryClosureBlockers(defs, before)
    const paidResult = await query(
      `select coalesce(sum(amount), 0)::numeric as total from payments where customer_id = $1`,
      [customerId]
    )
    const totalReceived =
      Number(paidResult.rows[0]?.total || 0) +
      financeReceivedFromValues(before.categories.finance)
    const paymentBlocker = paymentClosureBlocker(
      customerState.rows[0].total_due,
      totalReceived
    )
    if (paymentBlocker) blockers.push(paymentBlocker)
    if (blockers.length) {
      throw new HttpError(
        409,
        `Complete all applicable sections and collect 100% payment before closure: ${blockers.join(', ')}`,
        { blockers }
      )
    }
  }

  const beforeValues = before.categories[def.key] || {}
  const resolvedSubStages = subStages.map((item) => {
    const sub = def.subStages.find(
      (candidate) => candidate.key === item.key || candidate.dbKey === item.key
    )
    return {
      ...item,
      sub,
      normalizedDate:
        item.date === undefined
          ? beforeValues[`${sub.key}Date`] || null
          : toDateStr(item.date),
    }
  })
  for (const item of resolvedSubStages) {
    const lock = stageChangeLock(
      def,
      beforeValues,
      item.sub.key,
      toFeStatus(item.value),
      item.normalizedDate
    )
    if (!lock.allowed) {
      throw new HttpError(
        409,
        lock.message ||
          (lock.openStage
            ? `Complete the current step first: ${lock.openStage.label}`
            : `${def.label} is already complete`),
        {
          code: 'SEQUENTIAL_LOCK',
          openSubStage: lock.openStage
            ? { key: lock.openStage.key, label: lock.openStage.label }
            : null,
          attemptedSubStage: lock.attemptedStage
            ? { key: lock.attemptedStage.key, label: lock.attemptedStage.label }
            : null,
        }
      )
    }
  }
  if (def.key === 'finance' && Object.keys(extra).length) {
    extra = normalizeFinanceExtra(extra, beforeValues)
  }
  const stageChanged = resolvedSubStages.some((item) => {
    return (
      toFeStatus(item.value) !== beforeValues[item.sub.key] ||
      item.normalizedDate !== (beforeValues[`${item.sub.key}Date`] || null)
    )
  })
  const notesChanged =
    payload.notes !== undefined &&
    (payload.notes || '') !== (before.categoryNotes[def.key] || '')
  const rejectionChanged =
    payload.rejectionReason !== undefined &&
    (payload.rejectionReason || '') !== (beforeValues.rejectionReason || '')
  const extraChanged = Object.entries(extra).some(([key, value]) => {
    const current = beforeValues[key] ?? null
    return (value ?? null) !== current
  })
  const subsidyChanged =
    def.key === 'pmSuryaghar' &&
    ((payload.subsidyAmount !== undefined &&
      (payload.subsidyAmount == null ? null : Number(payload.subsidyAmount)) !==
        (customerState.rows[0].subsidy_amount == null
          ? null
          : Number(customerState.rows[0].subsidy_amount))) ||
      (payload.subsidyReceivedDate !== undefined &&
        (payload.subsidyReceivedDate || null) !==
          toDateStr(customerState.rows[0].subsidy_received_date)))
  const nextValues = { ...beforeValues }
  for (const item of resolvedSubStages) {
    nextValues[item.sub.key] = toFeStatus(item.value)
  }
  const nextCategoryStatus = getCategoryStatus(def.subStages, nextValues, def.key)
  const startsPipeline =
    customerState.rows[0].overall_status === 'New' &&
    ['In progress', 'Completed', 'Rejected'].includes(nextCategoryStatus)

  if (
    !stageChanged &&
    !notesChanged &&
    !rejectionChanged &&
    !extraChanged &&
    !subsidyChanged &&
    !startsPipeline
  ) {
    return {
      customer: await getCustomerById(customerId),
      notificationCreated: false,
    }
  }

  await withTransaction(async (client) => {
    for (const item of resolvedSubStages) {
      const dbValue = toDbStatus(toFeStatus(item.value))
      const stageDate = item.normalizedDate
      await client.query(
        `insert into customer_sub_stages (customer_id, category, sub_stage_key, value, stage_date, updated_by)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (customer_id, category, sub_stage_key)
         do update set
           value = excluded.value,
           stage_date = excluded.stage_date,
           updated_by = excluded.updated_by,
           updated_at = now()`,
        [customerId, def.dbKey, item.sub.dbKey, dbValue, stageDate, user.id]
      )
    }

    const extraMapped = {}
    if (extra.bankName !== undefined) extraMapped.bank_name = extra.bankName
    if (extra.loanAmount !== undefined) extraMapped.loan_amount = extra.loanAmount
    if (extra.amountReceived !== undefined) extraMapped.amount_received = extra.amountReceived
    if (extra.receivedDate !== undefined) extraMapped.received_date = extra.receivedDate
    if (extra.installment1Amount !== undefined) {
      extraMapped.installment1_amount = extra.installment1Amount
    }
    if (extra.installment1Date !== undefined) {
      extraMapped.installment1_date = extra.installment1Date
    }
    if (extra.installment2Amount !== undefined) {
      extraMapped.installment2_amount = extra.installment2Amount
    }
    if (extra.installment2Date !== undefined) {
      extraMapped.installment2_date = extra.installment2Date
    }

    await client.query(
      `update customer_categories
       set notes = coalesce($1, notes),
           rejection_reason = coalesce($2, rejection_reason),
           extra = case when $3::jsonb = '{}'::jsonb then extra else extra || $3::jsonb end,
           updated_by = $4,
           updated_at = now()
       where customer_id = $5 and category = $6`,
      [
        notes ?? null,
        rejectionReason ?? null,
        JSON.stringify(extraMapped),
        user.id,
        customerId,
        def.dbKey,
      ]
    )

  })

  if (def.key === 'pmSuryaghar' && (payload.subsidyAmount !== undefined || payload.subsidyReceivedDate !== undefined)) {
    await query(
      `update customers
       set subsidy_amount = coalesce($1, subsidy_amount),
           subsidy_received_date = coalesce($2, subsidy_received_date)
       where id = $3`,
      [
        payload.subsidyAmount === undefined || payload.subsidyAmount === null
          ? null
          : Number(payload.subsidyAmount),
        payload.subsidyReceivedDate || null,
        customerId,
      ]
    )
  }

  if (closesProject) {
    await query(`update customers set overall_status = 'Completed' where id = $1`, [customerId])
  } else if (def.key === 'closure' && subStages.some((item) => toFeStatus(item.value) === 'No')) {
    await query(
      `update customers set overall_status = 'In Progress'
       where id = $1 and overall_status = 'Completed'`,
      [customerId]
    )
  } else if (startsPipeline) {
    await query(
      `update customers set overall_status = 'In Progress'
       where id = $1 and overall_status = 'New'`,
      [customerId]
    )
  }

  return {
    customer: await getCustomerById(customerId),
    notificationCreated: false,
  }
}

export async function setCustomerActive(customerId, isActive, user) {
  const { rows } = await query(
    `select id, overall_status, is_active from customers where id = $1`,
    [customerId]
  )
  const customer = rows[0]
  if (!customer) throw new HttpError(404, 'Customer not found')
  if (!isActive && customer.overall_status === 'Completed') {
    throw new HttpError(409, 'Completed customers cannot be marked inactive')
  }
  if (customer.is_active === isActive) return getCustomerById(customerId)

  await query(
    `update customers set is_active = $1, updated_at = now() where id = $2`,
    [isActive, customerId]
  )
  return getCustomerById(customerId)
}

export async function updateCategoryNotes(customerId, categoryKey, notes, user) {
  const dbKey = toDbCategory(categoryKey)
  await query(
    `insert into customer_categories (customer_id, category, notes, updated_by)
     values ($1, $2, $3, $4)
     on conflict (customer_id, category)
     do update set notes = excluded.notes, updated_by = excluded.updated_by, updated_at = now()`,
    [customerId, dbKey, notes ?? '', user.id]
  )
  return getCustomerById(customerId)
}

export async function updateCategoryExtra(customerId, categoryKey, extraPatch, user) {
  const dbKey = toDbCategory(categoryKey)
  if (dbKey === 'finance') {
    const result = await saveCategory(customerId, categoryKey, { extra: extraPatch }, user)
    return result.customer
  }
  const mapped = {}
  if (extraPatch.bankName != null) mapped.bank_name = extraPatch.bankName
  if (extraPatch.loanAmount != null) mapped.loan_amount = extraPatch.loanAmount
  if (extraPatch.amountReceived != null) mapped.amount_received = extraPatch.amountReceived
  if (extraPatch.receivedDate != null) mapped.received_date = extraPatch.receivedDate
  if (extraPatch.rejectionReason != null) {
    await query(
      `update customer_categories set rejection_reason = $1, updated_by = $2, updated_at = now()
       where customer_id = $3 and category = $4`,
      [extraPatch.rejectionReason, user.id, customerId, dbKey]
    )
  }

  await query(
    `insert into customer_categories (customer_id, category, extra, updated_by)
     values ($1, $2, $3::jsonb, $4)
     on conflict (customer_id, category)
     do update set extra = customer_categories.extra || excluded.extra,
                   updated_by = excluded.updated_by,
                   updated_at = now()`,
    [customerId, dbKey, JSON.stringify(mapped), user.id]
  )
  return getCustomerById(customerId)
}

export async function enableOptionalCategory(customerId, categoryKey, user) {
  const defs = await loadCategoryDefs()
  const def = defs.find((d) => d.key === categoryKey || d.dbKey === categoryKey)
  if (!def) throw new HttpError(404, 'Unknown category')
  if (!def.optional) throw new HttpError(400, 'Category is not optional')

  await withTransaction(async (client) => {
    await client.query(
      `insert into customer_categories (customer_id, category, updated_by)
       values ($1, $2, $3)
       on conflict (customer_id, category) do nothing`,
      [customerId, def.dbKey, user.id]
    )
    for (const sub of def.subStages) {
      await client.query(
        `insert into customer_sub_stages (customer_id, category, sub_stage_key, value, updated_by)
         values ($1, $2, $3, $4, $5)
         on conflict (customer_id, category, sub_stage_key) do nothing`,
        [customerId, def.dbKey, sub.dbKey, toDbStatus(sub.options[0]), user.id]
      )
    }
  })
  return getCustomerById(customerId)
}

export async function disableOptionalCategory(customerId, categoryKey, user) {
  const defs = await loadCategoryDefs()
  const def = defs.find((d) => d.key === categoryKey || d.dbKey === categoryKey)
  if (!def?.optional) throw new HttpError(400, 'Only optional categories can be disabled')

  await withTransaction(async (client) => {
    await client.query(
      `delete from customer_sub_stages where customer_id = $1 and category = $2`,
      [customerId, def.dbKey]
    )
    await client.query(
      `delete from customer_categories where customer_id = $1 and category = $2`,
      [customerId, def.dbKey]
    )
  })
  return getCustomerById(customerId)
}

export async function addPayment(customerId, payment, user) {
  const { rows } = await query(
    `insert into payments (customer_id, amount, mode, paid_on, created_by)
     values ($1, $2, $3, $4, $5)
     returning *`,
    [
      customerId,
      Number(payment.amount),
      toDbPaymentMode(payment.mode),
      payment.date,
      user.id,
    ]
  )
  return {
    id: rows[0].id,
    amount: Number(rows[0].amount),
    mode: toFePaymentMode(rows[0].mode),
    date: rows[0].paid_on,
  }
}

export async function listPayments(customerId) {
  const { rows } = await query(
    `select * from payments where customer_id = $1 order by paid_on desc`,
    [customerId]
  )
  return rows.map((p) => ({
    id: p.id,
    amount: Number(p.amount),
    mode: toFePaymentMode(p.mode),
    date: p.paid_on,
  }))
}

export async function addDocument(
  customerId,
  { type, customName, fileName, fileUrl, storagePath },
  user
) {
  const resolved = resolveDocumentType(type, customName)
  const { rows } = await query(
    `insert into documents (
       customer_id, doc_type, custom_name, file_name, file_url, storage_path, uploaded_by
     ) values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [customerId, resolved.docType, resolved.customName, fileName, fileUrl, storagePath, user.id]
  )
  return {
    id: rows[0].id,
    type: rows[0].custom_name || toFeDocumentType(rows[0].doc_type),
    customName: rows[0].custom_name || null,
    fileName: rows[0].file_name,
    fileUrl: rows[0].file_url,
    storagePath: rows[0].storage_path,
    uploadedAt: rows[0].uploaded_at,
  }
}

export async function getDocument(customerId, documentId) {
  const { rows } = await query(
    `select * from documents where id = $1 and customer_id = $2`,
    [documentId, customerId]
  )
  if (!rows[0]) throw new HttpError(404, 'Document not found')
  return rows[0]
}

export async function deleteDocumentRecord(customerId, documentId, user) {
  const { rows } = await query(
    `delete from documents where id = $1 and customer_id = $2 returning *`,
    [documentId, customerId]
  )
  if (!rows[0]) throw new HttpError(404, 'Document not found')
  return rows[0]
}

export async function updateSubsidyMeta(customerId, { subsidyAmount, subsidyReceivedDate }, user) {
  await query(
    `update customers
     set subsidy_amount = coalesce($1, subsidy_amount),
         subsidy_received_date = coalesce($2, subsidy_received_date)
     where id = $3`,
    [
      subsidyAmount == null ? null : Number(subsidyAmount),
      subsidyReceivedDate || null,
      customerId,
    ]
  )
  return getCustomerById(customerId)
}

export async function getDashboardSummary(user) {
  const { rows } = await query(
    `select
       count(*) filter (where is_active = true)::int as total,
       count(*) filter (where is_active = false)::int as inactive,
       count(*) filter (where is_active = true and overall_status = 'New')::int as new_count,
       count(*) filter (where is_active = true and overall_status = 'In Progress')::int as progress_count,
       count(*) filter (where is_active = true and overall_status = 'Completed')::int as completed_count
     from customers`
  )
  const summary = rows[0]
  const result = {
    total: summary.total,
    inactive: summary.inactive,
    counts: {
      New: summary.new_count,
      'In progress': summary.progress_count,
      Completed: summary.completed_count,
    },
  }
  if (hasFeature(user, 'pipelineFilters')) {
    result.pipeline = await getPipelineQueueSummary({
      includePayments: hasFeature(user, 'payments'),
    })
  }
  return result
}

export async function getRecentActivity(limit = 10) {
  return []
}
