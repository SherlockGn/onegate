import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)

export async function hashPassword(password) {
    const salt = randomBytes(16)
    const key = await scrypt(password, salt, 64)
    return `${salt.toString('hex')}:${key.toString('hex')}`
}

export async function verifyPassword(password, stored) {
    const [saltHex, keyHex] = stored.split(':')
    const expected = Buffer.from(keyHex, 'hex')
    const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), 64)
    return timingSafeEqual(expected, actual)
}

export function newToken() {
    return randomBytes(32).toString('base64url')
}
