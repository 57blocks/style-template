package fixtures

// Breaks one style rule per marked line, on purpose.
// A `// expect: STY-xxx` comment applies to the next line.

// expect: STY-002
import java.util.*

// expect: STY-003
fun Get_user(): Int = ArrayList<Int>().size

fun dropError() {
    try {
        Thread.sleep(1)
    // expect: STY-005
    } catch (e: InterruptedException) {
    }
}

fun sayHello() {
    // expect: STY-006
    println("hello")
}

fun readEnv(): String? {
    // expect: STY-007
    return System.getenv("HOME")
}

// expect: STY-004
@Suppress("UNCHECKED_CAST")
fun suppressed(o: Any): List<String> = o as List<String>

// expect: STY-010
// TODO fix this later
fun later() {}

// expect: STY-008
fun complexBranching(a: Int, b: Int, c: Int): Int {
    var n = 0
    if (a > 0) {
        if (b > 0) {
            if (c > 0) n++
            else if (c < -10) n--
            else if (c < -20) n -= 2
        } else if (b < -10) {
            for (i in 0 until a) {
                if (i % 2 == 0 && i % 3 == 0) n += i
                else if (i % 5 == 0) n -= i
            }
        }
    } else if (a < -5) {
        n = 7
    }
    return n
}

// expect: STY-013
fun retryDelay(attempt: Int): Int = attempt * 250

fun readOrNull(path: java.nio.file.Path): String? =
    try {
        java.nio.file.Files.readString(path)
        // expect: STY-015
    } catch (e: Exception) {
        null
    }
