export interface BrowserConfigInput {
    arguments?: string[];
    binaryLocation?: string | null;
    binary_location?: string | null;
    extensions?: string[];
    usePrivateWindow?: boolean;
    use_private_window?: boolean;
    userDataDir?: string | null;
    user_data_dir?: string | null;
    profileName?: string | null;
    profile_name?: string | null;
    noSandbox?: boolean;
    no_sandbox?: boolean;
}
export declare class BrowserConfig {
    readonly arguments: string[];
    readonly binaryLocation: string;
    readonly extensions: string[];
    readonly usePrivateWindow: boolean;
    readonly userDataDir: string;
    readonly profileName: string;
    readonly noSandbox: boolean;
    constructor(input?: BrowserConfigInput);
}
export interface LoginConfigInput {
    mode?: "credentials" | "manual";
    expectedAccountSha256?: string;
    expected_account_sha256?: string;
    username?: string | null;
    password?: string | null;
}
export declare class LoginConfig {
    readonly mode: "credentials" | "manual";
    readonly expectedAccountSha256: string;
    readonly username: string;
    readonly password: string;
    constructor(input?: LoginConfigInput);
}
