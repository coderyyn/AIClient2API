import fs from 'node:fs';

const potluck = fs.readFileSync('static/potluck.html', 'utf8').replace(/\r\n/g, '\n');
const usageManager = fs.readFileSync('static/app/usage-manager.js', 'utf8').replace(/\r\n/g, '\n');

function extractFunction(source, name, indent = '') {
    const start = source.indexOf(`${indent}function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf(`\n${indent}}`, start);
    return source.slice(start, end + indent.length + 2);
}

function loadAdmin(mode = 'actual') {
    const container = { innerHTML: '' };
    const names = ['formatUsd', 'getActualCostUsd', 'getDisplayCostUsd', 'formatDisplayCost',
        'addCostBucket', 'rollupProviderCostFromAccounts', 'renderDistribution'];
    const helpers = names.map(name => extractFunction(potluck, name, '        ')).join('\n');
    return new Function('currentConversionModel', 'document', `
        const ACTUAL_VALUE_MODE = 'actual';
        const escapeHtml = value => String(value);
        const usageTokens = item => Number(item?.totalTokens || 0);
        const formatNumber = value => String(value);
        const formatTokenCompact = value => String(value);
        ${helpers}
        return { formatDisplayCost, rollupProviderCostFromAccounts, renderDistribution };
    `)(mode, { getElementById: () => container, container });
}

describe('admin equivalent dollar display', () => {
    const accountCost = new Function('formatUsd', `${extractFunction(usageManager, 'renderAccountUsageCost')}; return renderAccountUsageCost;`)(value => `$${Number(value).toFixed(2)}`);

    test.each([
        [{ actualUsd: 0, estimatedUsd: 3 }, '$3.00'],
        [{ usd: 7, actualUsd: 1, estimatedUsd: 2 }, '$7.00'],
        [{ actualUsd: 2, estimatedPriceTokens: 10 }, '$2.00']
    ])('account displays the amount alone and admin labels estimated portions: %j', (cost, amount) => {
        const accountHtml = accountCost({ cost });
        expect(accountHtml).toContain(`<span>${amount}</span>`);
        expect(accountHtml).toContain('title="按实际渠道折算。月限额和实际账单单独计算。"');
        expect(accountHtml).not.toMatch(/等价美元|含估算/);

        const adminHtml = loadAdmin().formatDisplayCost(cost);
        expect(adminHtml).toContain(amount);
        expect(adminHtml).toContain('含估算');
        expect(adminHtml).toContain('等价美元');
    });

    test('known prices do not gain an estimation marker and missing-price notice survives', () => {
        expect(accountCost({ cost: { usd: 2 } })).not.toContain('含估算');
        expect(loadAdmin().formatDisplayCost({ usd: 2 })).not.toContain('含估算');
        expect(accountCost({ cost: { missingPriceTokens: 5 } })).toContain('费用不可完整估算');
        expect(loadAdmin().formatDisplayCost({ missingPriceTokens: 301000, usd: 0 })).toContain('费用不可完整估算');
        expect(loadAdmin().formatDisplayCost({ missingPriceTokens: 301000, usd: 2 })).toContain('部分未计价');
    });

    test('conversion keeps convertedUsd and distinguishes it from equivalent dollars', () => {
        const html = loadAdmin('synthetic-model').formatDisplayCost({ usd: 7, convertedUsd: 9, estimatedUsd: 7 });
        expect(html).toContain('$9.00');
        expect(html).not.toContain('$7.00');
        expect(html).not.toContain('含估算');
        expect(html).toContain('换算');
    });

    test('provider headers retain an entirely estimated account total', () => {
        const provider = { summary: {}, accounts: [{ summary: { cost: { actualUsd: 0, estimatedUsd: 4, estimatedPriceTokens: 20 } } }] };
        const admin = loadAdmin();
        admin.rollupProviderCostFromAccounts(provider);
        expect(provider.summary.cost?.usd).toBe(4);
        expect(admin.formatDisplayCost(provider.summary.cost)).toContain('含估算');
    });

    test('other distribution row retains an entirely estimated amount', () => {
        const container = { innerHTML: '' };
        const helpers = ['formatUsd', 'getActualCostUsd', 'getDisplayCostUsd', 'formatDisplayCost', 'addCostBucket', 'renderDistribution']
            .map(name => extractFunction(potluck, name, '        ')).join('\n');
        new Function('document', `
            const currentConversionModel = 'actual', ACTUAL_VALUE_MODE = 'actual';
            const escapeHtml = value => value, usageTokens = item => item.totalTokens || 0;
            const formatNumber = value => value, formatTokenCompact = value => value;
            ${helpers}
            renderDistribution('synthetic', {
                first: { count: 2, totalTokens: 2 },
                second: { count: 1, totalTokens: 1, cost: { actualUsd: 0, estimatedUsd: 6 } }
            }, 3, { maxItems: 1 });
        `)({ getElementById: () => container });
        const other = container.innerHTML.slice(container.innerHTML.indexOf('其他 ('));
        expect(other).toContain('$6.00');
        expect(other).toContain('含估算');
    });

    test('admin labels explain the valuation and preserve the separate monthly limit', () => {
        expect(potluck).toContain('<option value="actual">等价美元</option>');
        expect(potluck).not.toContain('<option value="actual">真实</option>');
        expect(potluck).toContain('历史明细不足时标注含估算');
        expect(potluck).toContain('每月金额上限（美元）');
        expect(potluck).toContain('本月金额 / 月上限（北京时间自然月）');
        expect(potluck).not.toContain('formatUsd(getDisplayCostUsd(summary.cost))');
        expect(potluck).not.toContain('formatUsd(getDisplayCostUsd(rangeMetrics.cost))');
        expect(potluck).not.toContain('formatUsd(getDisplayCostUsd(key.cost))');
    });
});
