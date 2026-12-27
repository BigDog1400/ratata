import * as React from 'react'
import * as RN from 'react-native'
import { configureReactNativeRuntime } from './dist/esm/index.js'

configureReactNativeRuntime({ react: React, reactNative: RN })

export * from './dist/esm/index.js'
export { default } from './dist/esm/index.js'
