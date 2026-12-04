import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { SerialQueue } from '../concurrency/serial-queue.js'
import { DEFAULT_STAMP_TEMPLATE, type StampTemplate } from '../pdf/incremental-pdf-stamper.js'
import { InvalidStampLogoError, STAMP_LOGO_FORMAT, decodeStampLogo, loadStampLogo, type StampLogo, type StampLogoFormat } from '../pdf/stamp-logo.js'
import { STAMP_POSITION, type StampPosition } from '../pdf/stamp-placement.js'
import { InvalidPublicBaseUrlError, normalizePublicBaseUrl } from './public-base-url.js'

/** Where a setting's value comes from. A value from .env is fixed: the page cannot change it. */
export const SETTING_SOURCE = {
    ENV: 'env',
    SETTINGS: 'settings',
    DEFAULT: 'default',
} as const

export type SettingSource = (typeof SETTING_SOURCE)[keyof typeof SETTING_SOURCE]

/** Settings fixed in the environment (.env), each one optional. */
export interface SettingsOverrides {
    stampPosition?: StampPosition
    /** STAMP_LOGO_FILE: decoded at startup, as before the settings page existed. */
    stampLogoFile?: string
    publicBaseUrl?: string
}

export class SettingsInputError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'SettingsInputError'
    }
}

const LOGO_FILE = { [STAMP_LOGO_FORMAT.PNG]: 'stamp-logo.png', [STAMP_LOGO_FORMAT.JPEG]: 'stamp-logo.jpg' } as const

const fileSchema = z.object({
    version: z.literal(1),
    stamp: z.object({
        position: z.enum(STAMP_POSITION).nullable(),
        logo: z.object({ format: z.enum(STAMP_LOGO_FORMAT), uploadedAt: z.string() }).nullable(),
    }),
    publicEndpoint: z.object({ url: z.string().nullable(), updatedAt: z.string().nullable() }),
})

type SettingsFile = z.infer<typeof fileSchema>

const EMPTY: SettingsFile = { version: 1, stamp: { position: null, logo: null }, publicEndpoint: { url: null, updatedAt: null } }

export interface StampSettingsView {
    position: StampPosition
    positionSource: SettingSource
    logo: { format: StampLogoFormat; width: number; height: number; source: SettingSource } | null
    locked: { position: boolean; logo: boolean }
}

export interface PublicEndpointView {
    url: string | null
    source: SettingSource
    locked: boolean
    updatedAt: string | null
}

/**
 * Settings the operator changes from the settings page, kept in the data volume
 * (settings.json, and the logo next to it) so they survive restarts and updates without
 * touching .env or the containers. A value set in .env still wins and is shown as fixed,
 * so an existing installation keeps exactly the behaviour it had. A file that cannot be read
 * stops Stamp rather than being ignored, which would change the stamp silently.
 */
export class InstanceSettings {
    private readonly queue = new SerialQueue()

    private constructor(
        private readonly dataDir: string,
        private readonly overrides: SettingsOverrides,
        private state: SettingsFile,
        private readonly envLogo: StampLogo | null,
        private storedLogo: StampLogo | null
    ) {}

    static async open(dataDir: string, overrides: SettingsOverrides = {}): Promise<InstanceSettings> {
        const state = await readSettings(join(dataDir, 'settings.json'))
        const envLogo = overrides.stampLogoFile === undefined ? null : await loadStampLogo(overrides.stampLogoFile)
        let storedLogo: StampLogo | null = null
        if (state.stamp.logo !== null) {
            const path = join(dataDir, LOGO_FILE[state.stamp.logo.format])
            try {
                storedLogo = await decodeStampLogo(new Uint8Array(await readFile(path)))
            } catch (error) {
                const reason = error instanceof InvalidStampLogoError ? error.reason : ((error as NodeJS.ErrnoException).code ?? 'unreadable')
                throw new Error(`Unreadable stamp logo ${path} (${reason}): restore it, or remove the logo from ${join(dataDir, 'settings.json')}`)
            }
        }
        return new InstanceSettings(dataDir, overrides, state, envLogo, storedLogo)
    }

    /** Read on every stamp: a change applies to the next document. */
    stampTemplate(): StampTemplate {
        return { position: this.position().value, logo: this.envLogo ?? this.storedLogo ?? DEFAULT_STAMP_TEMPLATE.logo }
    }

    stampView(): StampSettingsView {
        const position = this.position()
        const logo = this.envLogo ?? this.storedLogo
        return {
            position: position.value,
            positionSource: position.source,
            logo: logo === null ? null : { format: logo.format, width: logo.width, height: logo.height, source: this.envLogo === null ? SETTING_SOURCE.SETTINGS : SETTING_SOURCE.ENV },
            locked: { position: this.overrides.stampPosition !== undefined, logo: this.overrides.stampLogoFile !== undefined },
        }
    }

    /** The logo in use, to show it in the settings page. */
    stampLogo(): StampLogo | null {
        return this.envLogo ?? this.storedLogo
    }

    setStampPosition(value: unknown): Promise<StampSettingsView> {
        return this.queue.run(async () => {
            if (this.overrides.stampPosition !== undefined) throw new SettingsInputError('La posición del sello está fijada en .env (STAMP_POSITION)')
            const position = z.enum(STAMP_POSITION).safeParse(value)
            if (!position.success) throw new SettingsInputError(`La posición debe ser una de: ${Object.values(STAMP_POSITION).join(', ')}`)
            await this.save({ ...this.state, stamp: { ...this.state.stamp, position: position.data } })
            return this.stampView()
        })
    }

    setStampLogo(bytes: Uint8Array): Promise<StampSettingsView> {
        return this.queue.run(async () => {
            if (this.overrides.stampLogoFile !== undefined) throw new SettingsInputError('El logotipo está fijado en .env (STAMP_LOGO_FILE)')
            let logo: StampLogo
            try {
                logo = await decodeStampLogo(bytes)
            } catch (error) {
                if (error instanceof InvalidStampLogoError) throw new SettingsInputError(`El logotipo no es válido: ${logoReason(error.reason)}`)
                throw error
            }
            await writeAtomically(join(this.dataDir, LOGO_FILE[logo.format]), logo.bytes)
            const previous = this.state.stamp.logo
            await this.save({ ...this.state, stamp: { ...this.state.stamp, logo: { format: logo.format, uploadedAt: new Date().toISOString() } } })
            this.storedLogo = logo
            if (previous !== null && previous.format !== logo.format) await rm(join(this.dataDir, LOGO_FILE[previous.format]), { force: true })
            return this.stampView()
        })
    }

    removeStampLogo(): Promise<StampSettingsView> {
        return this.queue.run(async () => {
            if (this.overrides.stampLogoFile !== undefined) throw new SettingsInputError('El logotipo está fijado en .env (STAMP_LOGO_FILE)')
            const previous = this.state.stamp.logo
            await this.save({ ...this.state, stamp: { ...this.state.stamp, logo: null } })
            this.storedLogo = null
            if (previous !== null) await rm(join(this.dataDir, LOGO_FILE[previous.format]), { force: true })
            return this.stampView()
        })
    }

    /** Public address of the evidence endpoint, or null while the entity has not given one. */
    publicBaseUrl(): string | null {
        return this.overrides.publicBaseUrl ?? this.state.publicEndpoint.url
    }

    publicEndpointView(): PublicEndpointView {
        const locked = this.overrides.publicBaseUrl !== undefined
        const url = this.publicBaseUrl()
        return {
            url,
            source: locked ? SETTING_SOURCE.ENV : url === null ? SETTING_SOURCE.DEFAULT : SETTING_SOURCE.SETTINGS,
            locked,
            updatedAt: this.state.publicEndpoint.updatedAt,
        }
    }

    /** Saves the public address; an empty value forgets it. Nothing is published on-chain here. */
    setPublicBaseUrl(value: unknown): Promise<PublicEndpointView> {
        return this.queue.run(async () => {
            if (this.overrides.publicBaseUrl !== undefined) throw new SettingsInputError('La URL pública está fijada en .env (PUBLIC_BASE_URL)')
            const text = typeof value === 'string' ? value.trim() : ''
            let url: string | null = null
            if (text !== '') {
                try {
                    url = normalizePublicBaseUrl(text)
                } catch (error) {
                    if (error instanceof InvalidPublicBaseUrlError) throw new SettingsInputError(`La URL pública ${publicUrlReason(error.message)}`)
                    throw error
                }
            }
            await this.save({ ...this.state, publicEndpoint: { url, updatedAt: new Date().toISOString() } })
            return this.publicEndpointView()
        })
    }

    private position(): { value: StampPosition; source: SettingSource } {
        if (this.overrides.stampPosition !== undefined) return { value: this.overrides.stampPosition, source: SETTING_SOURCE.ENV }
        if (this.state.stamp.position !== null) return { value: this.state.stamp.position, source: SETTING_SOURCE.SETTINGS }
        return { value: DEFAULT_STAMP_TEMPLATE.position, source: SETTING_SOURCE.DEFAULT }
    }

    private async save(next: SettingsFile): Promise<void> {
        await writeAtomically(join(this.dataDir, 'settings.json'), new TextEncoder().encode(`${JSON.stringify(fileSchema.parse(next), null, 2)}\n`))
        this.state = next
    }
}

async function readSettings(path: string): Promise<SettingsFile> {
    let text: string
    try {
        text = await readFile(path, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY
        throw error
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        parsed = undefined
    }
    const result = fileSchema.safeParse(parsed)
    if (!result.success) throw new Error(`Unreadable settings ${path}: restore it from a backup, or remove it to go back to the defaults`)
    return result.data
}

/** Write then rename: a crash never leaves a truncated file behind. */
async function writeAtomically(path: string, bytes: Uint8Array): Promise<void> {
    const directory = join(path, '..')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = join(directory, `.settings.${randomUUID()}.tmp`)
    await writeFile(temporary, bytes, { mode: 0o600 })
    await rename(temporary, path)
}

function logoReason(reason: string): string {
    if (reason.startsWith('is larger than')) return 'ocupa más de 512 KB'
    if (reason === 'is not a PNG or JPEG image') return 'no es una imagen PNG ni JPEG'
    return 'la imagen está dañada'
}

function publicUrlReason(reason: string): string {
    if (reason.startsWith('must use https')) return 'debe empezar por https:// (http solo se admite para localhost, en pruebas)'
    if (reason.includes('user or a password')) return 'no puede llevar usuario ni contraseña'
    if (reason.includes('query or a fragment')) return 'no puede llevar parámetros (?…) ni fragmento (#…)'
    return 'debe ser una dirección completa, por ejemplo https://evidencias.tu-entidad.es'
}
