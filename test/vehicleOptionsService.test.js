const { after, afterEach, beforeEach, describe, mock, test } = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const request = require('supertest')
const { startFakeModelService, freshVehicleOptions } = require('./helpers/fakeModelService')

const KEY = 'test-service-key-0123456789'
let modelService
let loaded

const useModelService = async ({ key = '' } = {}) => {
  modelService = await startFakeModelService({ key })
  process.env.ML_API_URL = ''
  process.env.ML_SERVICE_URL = modelService.url
  process.env.ML_SERVICE_KEY = KEY
  loaded = freshVehicleOptions()
}

const appWith = ({ optionsRouter, predictRouter }) => {
  const app = express()
  app.use(express.json())
  app.use('/api/vehicle-options', optionsRouter)
  app.use('/api/predict', predictRouter)
  app.use((err, req, res, next) => res.status(err.status || 500).json({ message: err.message }))
  return app
}

afterEach(async () => {
  mock.restoreAll()
  await modelService?.close()
  modelService = null
})
after(() => {
  delete process.env.ML_SERVICE_URL
  delete process.env.ML_SERVICE_KEY
})

describe('the vehicle list comes from the model service', () => {
  beforeEach(() => useModelService())

  test('is fetched with the service key and only once for many requests', async () => {
    await Promise.all([loaded.service.vehicleOptions(), loaded.service.vehicleOptions({ make: 'Hyundai' })])
    await loaded.service.vehicleOptions({ make: 'Honda' })
    assert.deepEqual(modelService.requests, [{ url: '/vehicle-options', key: KEY }])
  })

  test('is fetched again after an hour, and the earlier list is kept if the service is down by then', async () => {
    await loaded.service.vehicleOptions()
    const now = Date.now()
    mock.method(Date, 'now', () => now + 2 * 60 * 60 * 1000)
    await loaded.service.vehicleOptions()
    assert.equal(modelService.requests.length, 2)

    mock.method(Date, 'now', () => now + 4 * 60 * 60 * 1000)
    modelService.fail()
    const options = await loaded.service.vehicleOptions({ make: 'Hyundai' })
    assert.equal(modelService.requests.length, 3)
    assert.ok(options.makes.includes('Hyundai'))
  })

  test('is refused with 503 when the service is down and nothing was fetched yet', async () => {
    modelService.fail()
    await assert.rejects(loaded.service.vehicleOptions(), error => error.status === 503 && /temporarily unavailable/.test(error.message))
    modelService.fail(false)
    assert.ok((await loaded.service.vehicleOptions()).makes.includes('Toyota'), 'a failed fetch is not remembered')
  })

  test('is refused with 503 when the service answers with something that is not a vehicle list', async () => {
    modelService.answerWith({ detail: 'not a list' })
    await assert.rejects(loaded.service.vehicleOptions(), error => error.status === 503)
    modelService.answerWith(undefined)
    await assert.rejects(loaded.service.vehicleOptions(), error => error.status === 503)
  })

  test('is refused with 503 when the service rejects the key', async () => {
    await modelService.close()
    modelService = await startFakeModelService({ key: 'a-different-key' })
    process.env.ML_SERVICE_URL = modelService.url
    loaded = freshVehicleOptions()
    await assert.rejects(loaded.service.vehicleOptions(), error => error.status === 503)
    assert.equal(modelService.requests[0].key, KEY)
  })

  test('is refused with 503 when no model service is configured', async () => {
    process.env.ML_SERVICE_URL = ''
    process.env.ML_API_URL = ''
    loaded = freshVehicleOptions()
    await assert.rejects(loaded.service.vehicleOptions(), error => error.status === 503)
    assert.equal(modelService.requests.length, 0)
  })

  test('over HTTP: GET /api/vehicle-options answers from the list, and 503 when it cannot be had', async () => {
    const app = appWith(loaded)
    const response = await request(app).get('/api/vehicle-options').query({ make: 'Honda', model: 'Civic', year: 2020 })
    assert.equal(response.status, 200)
    assert.ok(response.body.models.includes('Civic'))
    assert.equal(response.body.supported, true)

    process.env.ML_SERVICE_URL = ''
    loaded = freshVehicleOptions()
    const down = await request(appWith(loaded)).get('/api/vehicle-options')
    assert.equal(down.status, 503)
  })

  test('over HTTP: a valuation for a vehicle the model never saw is rejected before the model is asked', async () => {
    const app = appWith(loaded)
    const unsupported = await request(app).post('/api/predict').send({ make: 'Example Motors', model: 'Imaginary', year: 2021, mileage: 30000, engineCapacity: 1300 })
    assert.equal(unsupported.status, 400)
    assert.ok(unsupported.body.errors.model)

    process.env.ML_SERVICE_URL = ''
    loaded = freshVehicleOptions()
    const unavailable = await request(appWith(loaded)).post('/api/predict').send({ make: 'Example Motors', model: 'Imaginary', year: 2021, mileage: 30000, engineCapacity: 1300 })
    assert.equal(unavailable.status, 503)
  })
})

// A copy of the shipped list as the model service sent it before variants existed (index version 1).
const withoutVariants = () => {
  const index = JSON.parse(JSON.stringify(require('./fixtures/vehicleOptions.json')))
  index.version = 1
  for (const make of index.makes) for (const model of make.models) for (const year of model.years) delete year.variants
  return index
}

describe('variants from the model service', () => {
  beforeEach(() => useModelService())

  test('a year with a list returns its variants and coverageLevel "variants"', async () => {
    const cultus = await loaded.service.vehicleOptions({ make: 'Suzuki', model: 'Cultus', year: 2021 })
    assert.equal(cultus.coverageLevel, 'variants')
    assert.deepEqual(cultus.variants.map(variant => variant.name), ['VXR', 'VXL', 'VXL AGS'])
    assert.deepEqual(cultus.variants[0], {
      name: 'VXR', engineCapacities: [998], transmissions: ['Manual'], fuelTypes: ['Petrol'], assemblyTypes: ['Local'], bodyType: 'Hatchback',
    })
    const corolla = await loaded.service.vehicleOptions({ make: 'Toyota', model: 'Corolla', year: 2022 })
    assert.deepEqual(corolla.variants[0].engineCapacities, [1798, 1800])
    assert.deepEqual(corolla.variants[1].fuelTypes, [])
  })

  test('a year without a list is "dataset" with no variants', async () => {
    const cultus = await loaded.service.vehicleOptions({ make: 'Suzuki', model: 'Cultus', year: 2017 })
    assert.equal(cultus.coverageLevel, 'dataset')
    assert.deepEqual(cultus.variants, [])
    assert.equal(cultus.supported, true)
  })

  test('years and models come only from the model service list', async () => {
    const alto = await loaded.service.vehicleOptions({ make: 'Suzuki' })
    assert.ok(!alto.models.includes('Alto'), 'no model from the retired hand-made catalogue')
    const cultus = await loaded.service.vehicleOptions({ make: 'Suzuki', model: 'Cultus' })
    assert.ok(Math.max(...cultus.years) <= 2022)
    const wagon = await loaded.service.vehicleOptions({ make: 'Suzuki', model: 'Wagon R', year: 2022 })
    assert.equal(wagon.coverageLevel, 'unsupported')
  })

  test('an old version 1 list without variants serves every car as "dataset"', async () => {
    modelService.answerWith(withoutVariants())
    const cultus = await loaded.service.vehicleOptions({ make: 'Suzuki', model: 'Cultus', year: 2021 })
    assert.equal(cultus.coverageLevel, 'dataset')
    assert.deepEqual(cultus.variants, [])
  })
})

describe('valuation requests are checked against the variant list', () => {
  beforeEach(() => useModelService())

  const cultusVxr = {
    make: 'Suzuki', model: 'Cultus', year: 2021, variant: 'VXR', mileage: 30000, engineCapacity: 998,
    transmission: 'Manual', fuelType: 'Petrol', bodyType: 'Hatchback', assemblyType: 'Local',
  }
  // The fake model service has no /predict, so a request that passes validation ends as 503 (model unavailable);
  // a 400 is a validation refusal and a 500 would be a crash.
  const send = body => request(appWith(loaded)).post('/api/predict').send(body)

  test('a listed variant with its own specifications passes validation', async () => {
    const response = await send(cultusVxr)
    assert.equal(response.status, 503, JSON.stringify(response.body))
  })

  test('no variant, and not "not listed", is refused with the exact message', async () => {
    const response = await send({ ...cultusVxr, variant: '' })
    assert.equal(response.status, 400)
    assert.equal(response.body.errors.variant, 'Select your variant, or choose "My variant is not listed".')
  })

  test('a variant that is not in the list is refused', async () => {
    const response = await send({ ...cultusVxr, variant: 'VXZ' })
    assert.equal(response.status, 400)
    assert.equal(response.body.errors.variant, 'This variant is not listed for the selected model year.')
  })

  test('the variant is matched without regard to case or spacing, and the list spelling is sent on', async () => {
    const response = await send({ ...cultusVxr, variant: ' vxr ' })
    assert.equal(response.status, 503, JSON.stringify(response.body))
    const checked = await loaded.service.validateDatasetConfiguration({ ...cultusVxr, variant: 'vxr' })
    assert.deepEqual(checked.errors, {})
    assert.equal(checked.input.variant, 'VXR')
  })

  test('spaces inside a variant name do not stop it matching', async () => {
    const checked = await loaded.service.validateDatasetConfiguration({ ...cultusVxr, variant: 'vxl  ags', transmission: 'Auto' })
    assert.deepEqual(checked.errors, {})
    assert.equal(checked.input.variant, 'VXL AGS')
  })

  test('without a list, whatever variant text a request carries is not sent to the model', async () => {
    const checked = await loaded.service.validateDatasetConfiguration({ make: 'Suzuki', model: 'Cultus', year: 2017, variant: 'anything at all', mileage: 30000, engineCapacity: 1000, transmission: 'Manual' })
    assert.deepEqual(checked.errors, {})
    assert.equal(checked.input.variant, '')
  })

  test('"not listed" reaches the model with no variant and without the flag', async () => {
    const checked = await loaded.service.validateDatasetConfiguration({ ...cultusVxr, variant: 'anything', variantNotListed: true, engineCapacity: 1000, assemblyType: '' })
    assert.deepEqual(checked.errors, {})
    assert.equal(checked.input.variant, '')
    assert.ok(!('variantNotListed' in checked.input))
  })

  test('a specification the variant does not have is refused', async () => {
    const engine = await send({ ...cultusVxr, engineCapacity: 1300 })
    assert.equal(engine.status, 400)
    assert.ok(engine.body.errors.engineCapacity)
    const gearbox = await send({ ...cultusVxr, variant: 'VXL AGS', transmission: 'Manual' })
    assert.equal(gearbox.status, 400)
    assert.ok(gearbox.body.errors.transmission)
    const blank = await send({ ...cultusVxr, fuelType: '' })
    assert.equal(blank.status, 400)
    assert.ok(blank.body.errors.fuelType)
  })

  test('a specification the variant leaves open is checked against the model year instead', async () => {
    const corolla = { make: 'Toyota', model: 'Corolla', year: 2022, variant: 'Altis X Manual 1.6', mileage: 30000, engineCapacity: 1598, transmission: 'Manual', bodyType: 'Sedan' }
    assert.equal((await send({ ...corolla, fuelType: 'Petrol' })).status, 503)
    const wrongFuel = await send({ ...corolla, fuelType: 'Diesel' })
    assert.equal(wrongFuel.status, 400)
    assert.ok(wrongFuel.body.errors.fuelType)
  })

  test('"My variant is not listed" uses the model year checks', async () => {
    const accepted = await send({ ...cultusVxr, variant: '', variantNotListed: true, engineCapacity: 1000, transmission: 'Auto', assemblyType: '' })
    assert.equal(accepted.status, 503, JSON.stringify(accepted.body))
    const refused = await send({ ...cultusVxr, variant: '', variantNotListed: true, engineCapacity: 1300 })
    assert.equal(refused.status, 400)
    assert.ok(refused.body.errors.engineCapacity)
  })

  test('without a list the variant text is not checked, the model year checks still are', async () => {
    const cultus2017 = { make: 'Suzuki', model: 'Cultus', year: 2017, variant: 'anything', mileage: 30000, engineCapacity: 1000, transmission: 'Manual' }
    assert.equal((await send(cultus2017)).status, 503)
  })

  test('the retired hand-made catalogue route is gone', async () => {
    const { createApp } = require('../server/app')
    const response = await request(createApp()).get('/api/vehicle-catalog')
    assert.equal(response.status, 404)
  })
})
