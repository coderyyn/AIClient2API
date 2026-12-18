// Never fall back to the Luna/image weight, including on pre-existing accounts.
export function nonLunaWeight(config) {
    const value = config?.nonLunaWeight;
    return Number.isInteger(value) && value >= 1 && value <= 100 ? value : 1;
}
