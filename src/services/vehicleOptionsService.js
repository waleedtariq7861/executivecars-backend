const axios = require('axios')
const { isConfigured, serviceBase, serviceHeaders } = require('./modelServiceClient')

// The list of makes, models, years and specifications the model was trained on belongs to the model service.
// It is fetched from there and kept in memory: it only changes when the model service is deployed again.
const REFRESH_AFTER_MS = 60 * 60 * 1000
let cached = null
let loading = null

const unavailable = () => Object.assign(new Error('The vehicle list is temporarily unavailable.'), { status: 503 })

const fetchIndex = async () => {
  const { data } = await axios.get(`${serviceBase()}/vehicle-options`, { timeout: 8000, headers: serviceHeaders() })
  if (!Array.isArray(data?.makes)) throw new Error('The model service returned an unexpected vehicle list')
  return data
}

const loadIndex = async () => {
  if (cached && Date.now() - cached.loadedAt < REFRESH_AFTER_MS) return cached.index
  if (!isConfigured()) throw unavailable()
  loading ||= fetchIndex()
    .then(index => {
      cached = { index, loadedAt: Date.now() }
      return index
    })
    .finally(() => { loading = null })
  try {
    return await loading
  } catch {
    // A list that was fetched earlier is still correct while the model service restarts.
    if (cached) return cached.index
    throw unavailable()
  }
}

// Names match without regard to case or spacing ("vxl  ags" is "VXL AGS").
const plain = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase()
const same = (a, b) => plain(a) === plain(b)
const values = (items = []) => items.map(item => item.value)

// A variant as the form uses it: the values each specification may take for this variant. One value is fixed,
// several are the only choices, none means the model year's own choices apply.
const variantFrom = variant => ({
  name: variant.name,
  engineCapacities: values(variant.engineCapacities),
  transmissions: values(variant.transmissions),
  fuelTypes: values(variant.fuelTypes),
  assemblyTypes: values(variant.assemblyTypes),
  bodyType: variant.bodyType || null,
})

const optionsFrom = (index, { make = '', model = '', year = '' } = {}) => {
  const datasetMake = index.makes.find(item => same(item.make, make))
  const dataset = datasetMake?.models.find(item => same(item.model, model))
  const selectedYear = dataset?.years.find(item => Number(item.year) === Number(year))
  const variants = (selectedYear?.variants || []).map(variantFrom)
  const source = selectedYear || { engines: [], transmissions: [], fuels: [], bodyTypes: [], assemblies: [] }
  return {
    version: index.version,
    makes: index.makes.map(item => item.make).sort(),
    models: datasetMake ? datasetMake.models.map(item => item.model).sort() : [],
    years: (dataset?.years.map(item => item.year) || []).sort((a, b) => b - a),
    variants,
    engines: values(source.engines),
    transmissions: values(source.transmissions),
    fuels: values(source.fuels),
    bodyTypes: values(source.bodyTypes),
    assemblies: values(source.assemblies),
    coverageLevel: variants.length ? 'variants' : (dataset ? 'dataset' : 'unsupported'),
    supported: Boolean(dataset),
    datasetModel: dataset?.model || null,
  }
}

const vehicleOptions = async (selection = {}) => optionsFrom(await loadIndex(), selection)

const MISSING_VARIANT = 'Select your variant, or choose "My variant is not listed".'
const UNLISTED_VARIANT = 'This variant is not listed for the selected model year.'

// Checks a valuation request against the vehicle list. Where the model year has a variant list, the variant must be
// one of them (or the customer says theirs is not listed), and every specification the variant fixes or limits must
// match it; anything the variant leaves open is checked against the model year. Returns the errors and the input to
// send to the model, with the variant in the list's own spelling (empty when no listed variant was chosen).
const validateDatasetConfiguration = async input => {
  const options = optionsFrom(await loadIndex(), { make: input.make, model: input.model, year: input.year })
  if (!options.supported) return { errors: { model: 'This make and model are not supported by the valuation dataset.' }, input }
  if (!options.years.includes(Number(input.year))) return { errors: { year: 'This model year is not supported by the valuation dataset.' }, input }

  let variant = null
  if (options.variants.length && !input.variantNotListed) {
    if (!input.variant) return { errors: { variant: MISSING_VARIANT }, input }
    variant = options.variants.find(item => same(item.name, input.variant))
    if (!variant) return { errors: { variant: UNLISTED_VARIANT }, input }
  }

  const errors = {}
  const check = (field, label, value, variantValues, yearValues, matches) => {
    if (variantValues.length) {
      if (!variantValues.some(option => matches(option, value))) errors[field] = `${label} does not match the selected variant.`
    } else if (yearValues.length && value && !yearValues.some(option => matches(option, value))) {
      errors[field] = `${label} is not supported for this vehicle year.`
    }
  }
  const sameNumber = (option, value) => Number(option) === Number(value)
  check('engineCapacity', 'Engine capacity', input.engineCapacity, variant?.engineCapacities || [], options.engines, sameNumber)
  check('transmission', 'Transmission', input.transmission, variant?.transmissions || [], options.transmissions, same)
  check('fuelType', 'Fuel type', input.fuelType, variant?.fuelTypes || [], options.fuels, same)
  check('bodyType', 'Body type', input.bodyType, variant?.bodyType ? [variant.bodyType] : [], options.bodyTypes, same)
  check('assemblyType', 'Assembly type', input.assemblyType, variant?.assemblyTypes || [], options.assemblies, same)

  // Only a listed variant reaches the model, in the list's spelling; free text never does.
  const { variantNotListed: _notListed, ...modelInput } = input
  return { errors, input: { ...modelInput, variant: variant ? variant.name : '' } }
}

module.exports = { vehicleOptions, validateDatasetConfiguration }
