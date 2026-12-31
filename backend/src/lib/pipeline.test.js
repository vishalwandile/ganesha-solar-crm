import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isRetiredSubStage,
  isStageDone,
  loanReceivedFromExtra,
  markPmWaitingOnInstallation,
  queueOpenStage,
  resolveCategoryPipeline,
  stageChangeLock,
} from './pipeline.js'

const installation = {
  key: 'installation',
  subStages: [
    { key: 'material', dbKey: 'material', label: 'Material', options: ['No', 'Yes'] },
    { key: 'work', dbKey: 'work', label: 'Work', options: ['Pending', 'Completed'] },
    { key: 'meter', dbKey: 'meter', label: 'Meter', options: ['Pending', 'Completed'] },
  ],
}

test('resolves first incomplete and contiguous last completed stages', () => {
  const result = resolveCategoryPipeline(installation, {
    material: 'Yes',
    work: 'Pending',
    meter: 'Completed',
  })
  assert.equal(result.openStage.key, 'work')
  assert.equal(result.lastCompletedStage.key, 'material')
  assert.equal(result.outOfSequence, true)
})

test('locks future stage changes without erasing legacy values', () => {
  const values = { material: 'No', work: 'Pending', meter: 'Completed' }
  const result = stageChangeLock(installation, values, 'work', 'Completed', null)
  assert.equal(result.allowed, false)
  assert.equal(result.openStage.key, 'material')
  assert.equal(values.meter, 'Completed')
})

test('allows current stage progress and completed-stage date correction', () => {
  const values = {
    material: 'Yes',
    materialDate: '2026-09-01',
    work: 'Pending',
    meter: 'Pending',
  }
  assert.equal(
    stageChangeLock(installation, values, 'work', 'Completed', '2026-09-02').allowed,
    true
  )
  assert.equal(
    stageChangeLock(installation, values, 'material', 'Yes', '2026-09-03').allowed,
    true
  )
  assert.equal(
    stageChangeLock(installation, values, 'material', 'No', '2026-09-01').allowed,
    false
  )
})

test('one UI save advances two steps only when sent as ordered requests', () => {
  const batched = { material: 'No', work: 'Pending', meter: 'Pending' }
  // Both steps in a single request: the second is validated against stored state.
  assert.equal(stageChangeLock(installation, batched, 'material', 'Yes', null).allowed, true)
  assert.equal(stageChangeLock(installation, batched, 'work', 'Completed', null).allowed, false)

  // Sequential requests: each one is applied before the next is validated.
  const sequential = { material: 'No', work: 'Pending', meter: 'Pending' }
  assert.equal(stageChangeLock(installation, sequential, 'material', 'Yes', null).allowed, true)
  sequential.material = 'Yes'
  assert.equal(stageChangeLock(installation, sequential, 'work', 'Completed', null).allowed, true)
  sequential.work = 'Completed'
  assert.equal(stageChangeLock(installation, sequential, 'meter', 'Completed', null).allowed, true)
})

test('uses category-aware completion and installment-aware receipts', () => {
  assert.equal(isStageDone('finance', 'Approved'), false)
  assert.equal(isStageDone('nameChange', 'Approved'), true)
  assert.equal(
    loanReceivedFromExtra({
      installment1_amount: 100000,
      installment2_amount: 80000,
      amount_received: 999999,
    }),
    180000
  )
  assert.equal(loanReceivedFromExtra({ amount_received: 140000 }), 140000)
  assert.equal(
    loanReceivedFromExtra({ amount_received: 140000, installment1_amount: null }),
    140000
  )
  // Customers without the finance track have no extra at all.
  assert.equal(loanReceivedFromExtra(null), 0)
  assert.equal(loanReceivedFromExtra(undefined), 0)
  assert.equal(loanReceivedFromExtra({}), 0)
})

const finance = {
  key: 'finance',
  subStages: [
    {
      key: 'bankLoan',
      dbKey: 'bank_loan',
      label: 'Bank Loan',
      options: ['Not applicable', 'Request submitted', 'Approved', 'Completed', 'Rejected'],
    },
  ],
}

test('bank loan accepts any status from any status', () => {
  const options = finance.subStages[0].options
  for (const from of options) {
    for (const to of options) {
      assert.equal(
        stageChangeLock(finance, { bankLoan: from }, 'bankLoan', to, null).allowed,
        true,
        `${from} -> ${to} should be allowed`
      )
    }
  }
  // Skipping ahead and stepping back are both fine now.
  assert.equal(
    stageChangeLock(finance, { bankLoan: 'Not applicable' }, 'bankLoan', 'Completed', null).allowed,
    true
  )
  assert.equal(
    stageChangeLock(finance, { bankLoan: 'Completed' }, 'bankLoan', 'Request submitted', null)
      .allowed,
    true
  )
})

const liveInstallation = {
  key: 'installation',
  subStages: [
    { key: 'panelInstallation', dbKey: 'panel_installation', label: 'Solar Panel Installation', options: ['Pending', 'Completed'] },
    { key: 'releaseOrder', dbKey: 'release_order', label: 'Release Order', options: ['Pending', 'Completed'] },
    { key: 'meterInstallation', dbKey: 'meter_installation', label: 'Meter Installation', options: ['Pending', 'Completed'] },
  ],
}

const livePm = {
  key: 'pmSuryaghar',
  subStages: [
    { key: 'application', dbKey: 'application', label: 'Application', options: ['Pending', 'Completed'] },
    { key: 'installationUploaded', dbKey: 'installation_uploaded', label: 'Installation Details Uploaded', options: ['Pending', 'Completed'] },
    { key: 'subsidyRequest', dbKey: 'subsidy_request', label: 'Subsidy Request', options: ['Pending', 'Claimed'] },
  ],
}

function pipelineFor(installationValues, pmValues) {
  return {
    installation: resolveCategoryPipeline(liveInstallation, installationValues),
    pmSuryaghar: resolveCategoryPipeline(livePm, pmValues),
  }
}

test('retires only the three removed installation steps', () => {
  assert.equal(isRetiredSubStage('installation', 'fabrication_material'), true)
  assert.equal(isRetiredSubStage('installation', 'fabrication_work'), true)
  assert.equal(isRetiredSubStage('installation', 'wiring'), true)
  assert.equal(isRetiredSubStage('installation', 'panel_installation'), false)
  assert.equal(isRetiredSubStage('installation', 'release_order'), false)
  assert.equal(isRetiredSubStage('installation', 'meter_installation'), false)
  assert.equal(isRetiredSubStage('pm_suryaghar', 'wiring'), false)
})

test('a customer who was pending on a removed step is now pending at Solar Panel Installation', () => {
  // Old data: fabrication/wiring values are ignored because they are no longer defined.
  const result = resolveCategoryPipeline(liveInstallation, {
    fabricationMaterial: 'No',
    fabricationWork: 'Pending',
    wiring: 'Pending',
  })
  assert.equal(result.openStage.key, 'panelInstallation')
})

test('a customer who finished panel installation but not wiring moves on to Release Order', () => {
  const result = resolveCategoryPipeline(liveInstallation, {
    panelInstallation: 'Completed',
    wiring: 'Pending',
  })
  assert.equal(result.openStage.key, 'releaseOrder')
})

test('PM Installation Details Uploaded is not pending until Solar Panel Installation is done', () => {
  const waiting = markPmWaitingOnInstallation(
    pipelineFor({ panelInstallation: 'Pending' }, { application: 'Completed' })
  )
  assert.equal(waiting.pmSuryaghar.openStage.key, 'installationUploaded')
  assert.equal(queueOpenStage(waiting.pmSuryaghar), null)
})

test('PM Installation Details Uploaded is pending once Solar Panel Installation is done', () => {
  const ready = markPmWaitingOnInstallation(
    pipelineFor({ panelInstallation: 'Completed' }, { application: 'Completed' })
  )
  assert.equal(queueOpenStage(ready.pmSuryaghar).key, 'installationUploaded')
})

test('the installation gate does not affect other PM steps', () => {
  const applicationOpen = markPmWaitingOnInstallation(
    pipelineFor({ panelInstallation: 'Pending' }, { application: 'Pending' })
  )
  assert.equal(queueOpenStage(applicationOpen.pmSuryaghar).key, 'application')

  const subsidyOpen = markPmWaitingOnInstallation(
    pipelineFor(
      { panelInstallation: 'Pending' },
      { application: 'Completed', installationUploaded: 'Completed' }
    )
  )
  assert.equal(queueOpenStage(subsidyOpen.pmSuryaghar).key, 'subsidyRequest')
})
