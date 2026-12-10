type SessionValue = string | number | boolean | null | undefined;

class PhpSessionReader {
    private offset = 0;

    constructor(private readonly data: string) {}

    read(): Map<string, SessionValue> {
        const fields = new Map<string, SessionValue>();
        while (this.offset < this.data.length) {
            const name = this.readUntil('|');
            if (!name || fields.has(name)) {
                throw new Error('Invalid session field');
            }
            fields.set(name, this.readValue());
        }
        return fields;
    }

    private expect(token: string): void {
        if (!this.data.startsWith(token, this.offset)) {
            throw new Error('Invalid session value');
        }
        this.offset += token.length;
    }

    private readUntil(delimiter: string): string {
        const end = this.data.indexOf(delimiter, this.offset);
        if (end < 0) {
            throw new Error('Incomplete session value');
        }
        const value = this.data.slice(this.offset, end);
        this.offset = end + delimiter.length;
        return value;
    }

    private readLength(): number {
        const value = this.readUntil(':');
        const length = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(length) || length > this.data.length) {
            throw new Error('Invalid session length');
        }
        return length;
    }

    private readValue(depth = 0): SessionValue {
        if (depth > 64) {
            throw new Error('Session nesting limit exceeded');
        }
        const type = this.data[this.offset++];
        if (type === 'N') {
            this.expect(';');
            return null;
        }
        this.expect(':');
        switch (type) {
            case 's': {
                const length = this.readLength();
                this.expect('"');
                const value = this.data.slice(this.offset, this.offset + length);
                this.offset += length;
                this.expect('";');
                return value;
            }
            case 'i': {
                const value = this.readUntil(';');
                if (!/^-?\d+$/.test(value)) {
                    throw new Error('Invalid session integer');
                }
                const integer = Number(value);
                return Number.isSafeInteger(integer) ? integer : undefined;
            }
            case 'b': {
                const value = this.readUntil(';');
                if (value !== '0' && value !== '1') {
                    throw new Error('Invalid session boolean');
                }
                return value === '1';
            }
            case 'd': {
                const value = this.readUntil(';');
                if (!/^(?:NAN|-?INF|[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?)$/.test(value)) {
                    throw new Error('Invalid session float');
                }
                return undefined;
            }
            case 'a': {
                const count = this.readLength();
                this.expect('{');
                for (let index = 0; index < count; index++) {
                    const keyType = this.data[this.offset];
                    if (keyType !== 'i' && keyType !== 's') {
                        throw new Error('Invalid session array key');
                    }
                    this.readValue(depth + 1);
                    this.readValue(depth + 1);
                }
                this.expect('}');
                return undefined;
            }
            default:
                throw new Error('Unsupported session value');
        }
    }
}

export function hasAuthenticatedSession(sessionData: string): boolean {
    try {
        const fields = new PhpSessionReader(sessionData).read();
        const login = fields.get('unraid_login');
        return typeof login === 'number' && login > 0 && fields.get('unraid_user') === 'root';
    } catch {
        return false;
    }
}
