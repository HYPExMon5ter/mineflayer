// Whether mocha arguments select tests by title: -g/--grep or -f/--fgrep, with the pattern in the
// same argument or in the next one
function selectsTests (args) {
  return args.some(arg => /^(-[gf]|--f?grep(=|$))/.test(arg))
}

module.exports = { selectsTests }
