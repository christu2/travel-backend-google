module.exports = {
    testEnvironment: 'node',
    coverageDirectory: 'coverage',
    collectCoverageFrom: [
        'index.js',
        'geminiService.js',
        'schemas.js'
    ],
    coverageThreshold: {
        global: {
            statements: 65,
            branches: 50,
            functions: 65,
            lines: 65
        }
    },
    testMatch: ['**/test/**/*.test.js'],
    testPathIgnorePatterns: ['/node_modules/', 'firestore\\.rules\\.test\\.js$'],
    verbose: true
};
