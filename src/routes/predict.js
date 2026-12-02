const express = require('express')
const { validateInput, predictPrice, modelOptions } = require('../services/valuationService')
const { validateDatasetConfiguration } = require('../services/vehicleOptionsService')
const { isConfigured } = require('../services/modelServiceClient')

const router = express.Router()

router.get('/health', (req, res) => {
  res.json({ status: 'ok', modelServiceConfigured: isConfigured() })
})

router.get('/options', async (req, res) => {
  const options = await modelOptions()
  res.json(options)
})

router.post('/', async (req, res, next) => {
  try {
    const { input, errors } = validateInput(req.body)
    if (Object.keys(errors).length) {
      return res.status(400).json({ message: 'Please correct the invalid valuation fields.', errors })
    }
    const configuration = await validateDatasetConfiguration(input)
    if (Object.keys(configuration.errors).length) return res.status(400).json({ message: 'Please correct the vehicle configuration.', errors: configuration.errors })
    const result = await predictPrice(configuration.input)
    return res.json(result)
  } catch (error) {
    if (error.status === 400) {
      return res.status(400).json({
        message: error.message,
        errors: error.errors || {},
      })
    }
    return next(error)
  }
})

module.exports = router
