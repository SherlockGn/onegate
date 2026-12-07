import { createInterface } from 'node:readline/promises'
import { hashPassword } from './auth.js'
import { openDb } from './db.js'

const USAGE = `Usage:
  node cli.js add-user <name>
  node cli.js passwd <name>
  node cli.js del-user <name>
  node cli.js list-users`

async function askPassword() {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const password = await rl.question('Password: ')
    rl.close()
    if (!password) {
        throw new Error('Password must not be empty')
    }
    return password
}

async function main() {
    const [command, name] = process.argv.slice(2)
    const db = openDb()
    if (command === 'list-users') {
        for (const user of db.listUsers()) {
            console.log(`${user.name}\t${new Date(user.created_at).toISOString()}`)
        }
        return
    }
    if (!name || !['add-user', 'passwd', 'del-user'].includes(command)) {
        console.log(USAGE)
        process.exitCode = 1
        return
    }
    const user = db.userByName(name)
    if (command === 'add-user') {
        if (user) {
            throw new Error(`User "${name}" already exists`)
        }
        db.insertUser(name, await hashPassword(await askPassword()))
        console.log(`Added user "${name}"`)
        return
    }
    if (!user) {
        throw new Error(`User "${name}" does not exist`)
    }
    if (command === 'passwd') {
        db.updatePassword(user.id, await hashPassword(await askPassword()))
        console.log(`Changed password of "${name}"`)
        return
    }
    db.deleteUser(user.id)
    console.log(`Deleted user "${name}" with all sessions and app state`)
}

try {
    await main()
} catch (err) {
    console.error(err.message)
    process.exitCode = 1
}
