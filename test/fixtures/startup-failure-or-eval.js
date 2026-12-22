if (process.env.FAIL_ON_STARTUP) {
  throw new Error('startup failed')
}

export default function (code) {
  return eval(code)
}
