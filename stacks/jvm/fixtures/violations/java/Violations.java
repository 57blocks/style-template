package fixtures;

// Breaks one style rule per marked line, on purpose.
// A `// expect: STY-xxx` comment applies to the next line.

// expect: STY-002
import java.util.*;

public class Violations {
    // expect: STY-003
    public int Get_user() {
        return new ArrayList<Integer>().size();
    }

    public void dropError() {
        try {
            Thread.sleep(1);
        // expect: STY-005
        } catch (InterruptedException e) {
        }
    }

    public void sayHello() {
        // expect: STY-006
        System.out.println("hello");
    }

    public String readEnv() {
        // expect: STY-007
        return System.getenv("HOME");
    }

    // expect: STY-004
    @SuppressWarnings("unchecked")
    public List<String> suppressed(Object o) {
        return (List<String>) o;
    }

    // expect: STY-010
    // TODO fix this later
    public void later() {}

    // expect: STY-008
    public int complexBranching(int a, int b, int c) {
        int n = 0;
        if (a > 0) {
            if (b > 0) {
                if (c > 0) n++;
                else if (c < -10) n--;
                else if (c < -20) n -= 2;
            } else if (b < -10) {
                for (int i = 0; i < a; i++) {
                    if (i % 2 == 0 && i % 3 == 0) n += i;
                    else if (i % 5 == 0) n -= i;
                }
            }
        } else if (a < -5) {
            n = 7;
        }
        return n;
    }

    public String label(int n) {
        // expect: STY-012
        return n > 0 ? "positive" : n < 0 ? "negative" : "zero";
    }

    public int retryDelay(int attempt) {
        // expect: STY-013
        return attempt * 250;
    }

    public String describe(int code) {
        // expect: STY-014
        switch (code) {
            case 0:
                return "open";
            case 1:
                return "paid";
        }
        return "unknown";
    }

    public String readOrNull(java.nio.file.Path path) {
        try {
            return java.nio.file.Files.readString(path);
            // expect: STY-015
        } catch (Exception e) {
            return null;
        }
    }
}
