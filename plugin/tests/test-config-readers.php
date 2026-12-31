#!/usr/bin/env php
<?php

$includeDir = dirname(__DIR__) . '/source/dynamix.unraid.net/usr/local/emhttp/plugins/dynamix.my.servers/include';
$docroot = sys_get_temp_dir() . '/config-readers-' . uniqid();
$testInclude = "$docroot/plugins/dynamix.my.servers/include";
$configDir = "$docroot/configs";
mkdir($testInclude, 0700, true);
mkdir($configDir, 0700, true);

register_shutdown_function(function () use ($docroot) {
    exec('rm -rf ' . escapeshellarg($docroot));
});

// CONFIG_DIR is a constant, so test copies that point at the temp directory.
$replacements = 0;
foreach (['api-config.php', 'connect-config.php'] as $file) {
    $source = str_replace(
        '/boot/config/plugins/dynamix.my.servers/configs',
        $configDir,
        file_get_contents("$includeDir/$file"),
        $count
    );
    $replacements += $count;
    file_put_contents("$testInclude/$file", $source);
}
if ($replacements !== 1) {
    echo "FAIL: expected to redirect CONFIG_DIR once, redirected $replacements times\n";
    exit(1);
}

require "$testInclude/connect-config.php";

$errors = [];
set_error_handler(function ($severity, $message) use (&$errors) {
    if (error_reporting() & $severity) {
        $errors[] = $message;
    }
    return true;
});
error_reporting(E_ALL);

$cases = [
    'missing file' => [null, []],
    'valid file' => ['{"username":"test"}', ['username' => 'test']],
    'malformed file' => ['{"username":', []],
    'empty file' => ['', []],
];
$failed = 0;

foreach (['ConnectConfig', 'ApiUserConfig'] as $class) {
    foreach ($cases as $name => [$contents, $expected]) {
        if ($contents !== null) {
            file_put_contents($class::CONFIG_PATH, $contents);
        }
        $errors = [];
        $actual = $class::getConfig();
        $level = error_reporting();
        $passed = $actual === $expected && $errors === [] && $level === E_ALL;
        echo ($passed ? 'PASS' : 'FAIL') . ": $class with $name\n";
        if (!$passed) {
            $failed++;
            echo '  returned: ' . json_encode($actual) . "\n";
            echo '  errors: ' . json_encode($errors, JSON_UNESCAPED_SLASHES) . "\n";
            echo "  error_reporting after read: $level\n";
        }
    }
}

exit($failed === 0 ? 0 : 1);
