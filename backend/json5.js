// A small JSON5 parser written for onegate: comments, trailing commas, single
// quotes, unquoted keys, hex numbers, Infinity and NaN. No third-party code.
//
// The parser walks the text itself so that every error can point at a line.

const WHITESPACE = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/
const IDENT_PART = /[\p{ID_Continue}$_\u200c\u200d]/u
const DIGIT = /[0-9]/
const HEX = /[0-9a-fA-F]/

export class Json5Error extends Error {
    constructor(message, line) {
        super(line ? `${message} (line ${line})` : message)
        this.name = 'Json5Error'
        this.line = line
    }
}

class Parser {
    constructor(text) {
        this.text = text
        this.pos = 0
        this.line = 1
    }

    error(message) {
        throw new Json5Error(message, this.line)
    }

    peek(offset = 0) {
        return this.text[this.pos + offset]
    }

    next() {
        const ch = this.text[this.pos++]
        if (ch === '\n') {
            this.line++
        }
        return ch
    }

    skip() {
        for (;;) {
            const ch = this.text[this.pos]
            if (ch === undefined) {
                return
            }
            if (ch === '\n') {
                this.line++
                this.pos++
                continue
            }
            if (WHITESPACE.test(ch)) {
                this.pos++
                continue
            }
            if (ch === '/' && this.peek(1) === '/') {
                while (this.pos < this.text.length && this.text[this.pos] !== '\n') {
                    this.pos++
                }
                continue
            }
            if (ch === '/' && this.peek(1) === '*') {
                const startLine = this.line
                this.pos += 2
                for (;;) {
                    if (this.pos >= this.text.length) {
                        throw new Json5Error('Unterminated block comment', startLine)
                    }
                    if (this.text[this.pos] === '*' && this.text[this.pos + 1] === '/') {
                        this.pos += 2
                        break
                    }
                    if (this.text[this.pos] === '\n') {
                        this.line++
                    }
                    this.pos++
                }
                continue
            }
            return
        }
    }

    word(name) {
        if (!this.text.startsWith(name, this.pos)) {
            return false
        }
        this.pos += name.length
        return true
    }

    parse() {
        this.skip()
        const value = this.parseValue()
        this.skip()
        if (this.pos < this.text.length) {
            this.error(`Unexpected ${JSON.stringify(this.text[this.pos])}`)
        }
        return value
    }

    parseValue() {
        const ch = this.peek()
        if (ch === undefined) {
            this.error('Unexpected end of input')
        }
        if (ch === '{') {
            return this.parseObject()
        }
        if (ch === '[') {
            return this.parseArray()
        }
        if (ch === '"' || ch === "'") {
            return this.parseString()
        }
        if (ch === '-' || ch === '+' || ch === '.' || DIGIT.test(ch)) {
            return this.parseNumber()
        }
        if (this.word('true')) {
            return true
        }
        if (this.word('false')) {
            return false
        }
        if (this.word('null')) {
            return null
        }
        if (this.word('Infinity')) {
            return Infinity
        }
        if (this.word('NaN')) {
            return NaN
        }
        this.error(`Unexpected ${JSON.stringify(ch)}`)
    }

    parseObject() {
        this.pos++
        const object = {}
        for (;;) {
            this.skip()
            if (this.peek() === '}') {
                this.pos++
                return object
            }
            const key = this.parseKey()
            this.skip()
            if (this.peek() !== ':') {
                this.error('Expected ":"')
            }
            this.pos++
            this.skip()
            object[key] = this.parseValue()
            this.skip()
            const ch = this.peek()
            if (ch === ',') {
                this.pos++
                continue
            }
            if (ch === '}') {
                this.pos++
                return object
            }
            this.error('Expected "," or "}"')
        }
    }

    parseArray() {
        this.pos++
        const list = []
        for (;;) {
            this.skip()
            if (this.peek() === ']') {
                this.pos++
                return list
            }
            list.push(this.parseValue())
            this.skip()
            const ch = this.peek()
            if (ch === ',') {
                this.pos++
                continue
            }
            if (ch === ']') {
                this.pos++
                return list
            }
            this.error('Expected "," or "]"')
        }
    }

    parseKey() {
        const ch = this.peek()
        if (ch === '"' || ch === "'") {
            return this.parseString()
        }
        const start = this.pos
        while (this.pos < this.text.length && IDENT_PART.test(this.text[this.pos])) {
            this.pos++
        }
        if (this.pos === start) {
            this.error('Expected a property name')
        }
        return this.text.slice(start, this.pos)
    }

    parseString() {
        const quote = this.next()
        let out = ''
        for (;;) {
            if (this.pos >= this.text.length) {
                this.error('Unterminated string')
            }
            const ch = this.next()
            if (ch === quote) {
                return out
            }
            if (ch !== '\\') {
                if (ch === '\n') {
                    this.error('Unterminated string')
                }
                out += ch
                continue
            }
            const escape = this.next()
            switch (escape) {
                case 'n':
                    out += '\n'
                    break
                case 't':
                    out += '\t'
                    break
                case 'r':
                    out += '\r'
                    break
                case 'b':
                    out += '\b'
                    break
                case 'f':
                    out += '\f'
                    break
                case 'v':
                    out += '\v'
                    break
                case '0':
                    out += '\0'
                    break
                case 'x': {
                    const hex = this.text.slice(this.pos, this.pos + 2)
                    if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
                        this.error('Invalid "\\x" escape')
                    }
                    out += String.fromCharCode(parseInt(hex, 16))
                    this.pos += 2
                    break
                }
                case 'u': {
                    const hex = this.text.slice(this.pos, this.pos + 4)
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                        this.error('Invalid "\\u" escape')
                    }
                    out += String.fromCharCode(parseInt(hex, 16))
                    this.pos += 4
                    break
                }
                case '\r':
                    if (this.peek() === '\n') {
                        this.pos++
                        this.line++
                    }
                    break
                case '\n':
                    break
                default:
                    out += escape
            }
        }
    }

    parseNumber() {
        const start = this.pos
        let sign = 1
        if (this.peek() === '+' || this.peek() === '-') {
            if (this.peek() === '-') {
                sign = -1
            }
            this.pos++
        }
        if (this.word('Infinity')) {
            return sign * Infinity
        }
        if (this.word('NaN')) {
            return NaN
        }
        if (this.text[this.pos] === '0' && /[xX]/.test(this.text[this.pos + 1] ?? '')) {
            this.pos += 2
            const hexStart = this.pos
            while (this.pos < this.text.length && HEX.test(this.text[this.pos])) {
                this.pos++
            }
            if (this.pos === hexStart) {
                this.error('Invalid hexadecimal number')
            }
            return sign * parseInt(this.text.slice(hexStart, this.pos), 16)
        }
        while (this.pos < this.text.length && DIGIT.test(this.text[this.pos])) {
            this.pos++
        }
        if (this.peek() === '.') {
            this.pos++
            while (this.pos < this.text.length && DIGIT.test(this.text[this.pos])) {
                this.pos++
            }
        }
        if (/[eE]/.test(this.peek() ?? '')) {
            this.pos++
            if (this.peek() === '+' || this.peek() === '-') {
                this.pos++
            }
            const exponentStart = this.pos
            while (this.pos < this.text.length && DIGIT.test(this.text[this.pos])) {
                this.pos++
            }
            if (this.pos === exponentStart) {
                this.error('Invalid exponent')
            }
        }
        const raw = this.text.slice(start, this.pos)
        const value = Number(raw)
        if (Number.isNaN(value)) {
            this.error(`Invalid number ${JSON.stringify(raw)}`)
        }
        return value
    }
}

export function parseJson5(text, name = 'JSON5') {
    try {
        return new Parser(String(text)).parse()
    } catch (err) {
        if (err instanceof Json5Error) {
            throw new Error(`${name}: ${err.message}`)
        }
        throw err
    }
}
