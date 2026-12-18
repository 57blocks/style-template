// Package violations breaks one style rule per marked line, on purpose.
// A `// expect: STY-xxx` comment applies to the next line.
package violations

import (
	"encoding/json"
	"fmt"
	"os"
)

// expect: STY-003
var userId = 1

// Exported is here so `userId` is used.
func Exported() int { return userId }

// DropError ignores an error.
func DropError() {
	// expect: STY-005
	_ = os.Remove("x")
}

// Print uses fmt instead of the logger.
func Print() {
	// expect: STY-006
	fmt.Println("hello")
}

// ReadEnv reads the environment outside the config package.
func ReadEnv() string {
	// expect: STY-007
	return os.Getenv("HOME")
}

// Untyped returns an empty interface.
// expect: STY-009
func Untyped() interface{} { return nil }

// Suppressed hides a finding with no reason.
func Suppressed() {
	var v int
	// expect: STY-004
	_ = json.Unmarshal(nil, &v) //nolint:errcheck
}

// Later has a TODO with no ticket.
// expect: STY-010
// TODO fix this later
func Later() {}

// Complex branches too much.
// expect: STY-008
func Complex(a, b, c int) int {
	n := 0
	if a > 0 {
		if b > 0 {
			if c > 0 {
				n++
			} else if c < -10 {
				n--
			}
		} else if b < -10 {
			for i := 0; i < a; i++ {
				if i%2 == 0 && i%3 == 0 {
					n += i
				}
			}
		}
	}
	return n
}

// expect: STY-013
func retryDelay(attempt int) int { return attempt * 250 }

type status int

const (
	statusOpen status = iota
	statusPaid
	statusVoid
)

func describe(s status) string {
	// expect: STY-014
	switch s {
	case statusOpen:
		return "open"
	case statusPaid:
		return "paid"
	}
	return "unknown"
}
