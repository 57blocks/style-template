// JVM style gates. Rule ids in messages map to ../../rules/rules.json.
// Java: Spotless (palantir-java-format), Checkstyle, PMD. Kotlin: Spotless (ktfmt), detekt.
import io.gitlab.arturbosch.detekt.Detekt

// Plugin versions must be literals here; verify checks them against
// rules/toolchain.json, where every other tool version below is read from.
plugins {
    java
    checkstyle
    pmd
    id("com.diffplug.spotless") version "8.12.0"
    id("io.gitlab.arturbosch.detekt") version "1.23.8"
}

repositories { mavenCentral() }

// The container mounts the whole repository, so the pin file is two levels up.
val pins = groovy.json.JsonSlurper().parse(file("../../rules/toolchain.json")) as Map<*, *>
fun pin(name: String) = pins[name] as String? ?: error("rules/toolchain.json has no \"$name\"")

dependencies {
    implementation("org.springframework.boot:spring-boot-starter-web:4.2.0")
    implementation("org.springframework.boot:spring-boot-starter-jdbc:4.2.0")
    runtimeOnly("org.postgresql:postgresql:42.7.15")
    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testImplementation("org.springframework.boot:spring-boot-starter-test:4.2.0")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher:6.1.3")
}

// `-PruntimeFixtures` runs the contract tests against the deliberately broken
// implementations in fixtures/runtime; `make verify` requires each of them to fail.
val runtimeFixtures = project.hasProperty("runtimeFixtures")
if (runtimeFixtures) sourceSets { test { java.srcDir("fixtures/runtime/java") } }

tasks.test {
    useJUnitPlatform()
    environment("STYLE_TEST_JDBC_URL", System.getenv("STYLE_TEST_JDBC_URL") ?: "")
    filter { if (runtimeFixtures) includeTestsMatching("*Bad*") else excludeTestsMatching("*Bad*") }
    // The broken run writes its own reports, so it never replaces the golden
    // run's, which the tests lock check reads.
    if (runtimeFixtures) {
        reports.junitXml.outputLocation = layout.buildDirectory.dir("test-results/runtimeFixtures")
        reports.html.outputLocation = layout.buildDirectory.dir("reports/tests/runtimeFixtures")
    }
    testLogging {
        events("failed")
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}

java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }

// Keep parameter names in the bytecode, as the Spring Boot plugin does; Spring
// binds unnamed @RequestParam/@PathVariable arguments by them.
tasks.withType<JavaCompile>().configureEach { options.compilerArgs.add("-parameters") }

// `-Pfixtures` points every gate at the deliberate violations instead of src/main.
val fixtures = project.hasProperty("fixtures")
val javaSrc = if (fixtures) "fixtures/violations/java" else "src/main/java"
val kotlinSrc = if (fixtures) "fixtures/violations/kotlin" else "src/main/kotlin"

sourceSets { main { java.setSrcDirs(listOf(javaSrc)) } }

// Test code is checked too, with the test rules: tests wire repositories into
// controllers and spell out the values they check (status codes, sizes).
// The fixtures stay out: they are compiled into the test source set only with
// -PruntimeFixtures, and they break rules on purpose.
checkstyle {
    toolVersion = pin("checkstyle")
    configFile = file("config/checkstyle.xml")
    configDirectory = file("config") // ${config_loc} in checkstyle.xml
    isIgnoreFailures = fixtures
    maxWarnings = 0
}

pmd {
    toolVersion = pin("pmd")
    ruleSetFiles = files("config/pmd.xml")
    ruleSets = listOf()
    isConsoleOutput = true
    isIgnoreFailures = fixtures
}

tasks.named<Checkstyle>("checkstyleTest") {
    configFile = file("config/checkstyle-test.xml")
    source = fileTree("src/test/java")
}

tasks.named<Pmd>("pmdTest") {
    ruleSetFiles = files("config/pmd-test.xml")
    source = fileTree("src/test/java")
}

spotless {
    java {
        target(if (fixtures) "fixtures/unformatted/**/*.java" else "src/*/java/**/*.java")
        palantirJavaFormat(pin("palantir-java-format"))
    }
    kotlin {
        target(if (fixtures) "fixtures/unformatted/**/*.kt" else "src/main/kotlin/**/*.kt")
        ktfmt(pin("ktfmt")).kotlinlangStyle()
    }
}

detekt {
    toolVersion = pin("detekt")
    source.setFrom(kotlinSrc)
    config.setFrom("config/detekt.yml")
    buildUponDefaultConfig = true
    ignoreFailures = fixtures
}

tasks.withType<Detekt>().configureEach {
    reports { xml.required = true; html.required = false; sarif.required = false; md.required = false; txt.required = false }
}

tasks.register("styleCheck") {
    dependsOn("spotlessCheck", "checkstyleMain", "pmdMain", "checkstyleTest", "pmdTest", "detekt")
}
