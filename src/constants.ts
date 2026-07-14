import type { Address } from "viem";

export const CHAIN_ID = 4663;
export const DEX_SCREENER_CHAIN_ID = "robinhood";

export const FACTORIES = {
  v2: "0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f" as Address,
  v3: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA" as Address,
} as const;

export const UNISWAP_DEPLOYMENTS = {
  v2Router02: "0x89e5db8b5aa49aa85ac63f691524311aeb649eba" as Address,
  v3QuoterV2: "0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7" as Address,
  v3SwapRouter02: "0xcaf681a66d020601342297493863e78c959e5cb2" as Address,
  v3NonfungiblePositionManager: "0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3" as Address,
} as const;

export const V3_POSITION_MANAGER_CREATION_BLOCK = 9_069;

export const QUOTE_TOKENS = {
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as Address,
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address,
  virtual: "0xc6911796042b15d7Fa4F6CDe69e245DdCd3d9c31" as Address,
} as const;

export const RESEARCH_REFERENCES = [
  {
    symbol: "CASHCAT",
    token: "0x020bfC650A365f8BB26819deAAbF3E21291018b4" as Address,
    pool: "0xA70fc67C9F69da90B63a0e4C05D229954574E313" as Address,
    version: "v3" as const,
    token0: "0x020bfC650A365f8BB26819deAAbF3E21291018b4" as Address,
    token1: QUOTE_TOKENS.weth,
    feeBps: 100,
  },
  {
    symbol: "HOODRAT",
    token: "0x8e62F281f282686fCa6dCB39288069a93fC23F1c" as Address,
    pool: "0x451c0DA3b774045a822A129eeDcc5C667DcbfDD8" as Address,
    version: "v2" as const,
    token0: QUOTE_TOKENS.weth,
    token1: "0x8e62F281f282686fCa6dCB39288069a93fC23F1c" as Address,
    feeBps: 30,
  },
  {
    symbol: "REPE",
    token: "0x5266eeafF092D6136AB63D18B975A60a0Cc0C8f7" as Address,
    pool: "0xB541C2936982DD5c4090783d8F395d3e613c8016" as Address,
    version: "v3" as const,
    token0: QUOTE_TOKENS.weth,
    token1: "0x5266eeafF092D6136AB63D18B975A60a0Cc0C8f7" as Address,
    feeBps: 100,
  },
  {
    symbol: "FIDEL",
    token: "0xDCa6da2ADcebE397C15f348F6EE38EE0eBe6b867" as Address,
    pool: "0x26C5D0aC31070F67C82cf92d043C86244587a626" as Address,
    version: "v3" as const,
    token0: QUOTE_TOKENS.weth,
    token1: "0xDCa6da2ADcebE397C15f348F6EE38EE0eBe6b867" as Address,
    feeBps: 100,
  },
  {
    symbol: "VEX",
    token: "0x8Ff92566f2e81BDd68EDfAa8cde73942A723796b" as Address,
    pool: "0x817f16F5D8da83d1B089B082c0172af3923618dA" as Address,
    version: "v2" as const,
    token0: "0x8Ff92566f2e81BDd68EDfAa8cde73942A723796b" as Address,
    token1: QUOTE_TOKENS.virtual,
    feeBps: 30,
  },
] as const;

export const V2_PAIR_CREATED_EVENT =
  "event PairCreated(address indexed token0, address indexed token1, address pair, uint256)" as const;

export const V3_POOL_CREATED_EVENT =
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)" as const;
