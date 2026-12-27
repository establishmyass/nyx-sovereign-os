/** In place of src/computer/driver.js, for a test of the app: the driver of no real system. */

import { StandinDriver } from './standin-driver.js'

export const openDriver = async () => new StandinDriver()
