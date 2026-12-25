// Multi-credential composite boolean evaluation tree (#1029).
//
// Evaluates customizable AND / OR / NOT boolean expression trees over up to
// `MAX_CREDENTIALS` independent issuer-signed credentials in a single atomic
// proof, revealing only policy satisfaction.
//
// Architecture:
//   - Trees are encoded as a post-order array of up to `MAX_NODES` nodes.
//   - Every internal gate at index `i` may only reference children with strictly
//     smaller indices (`left < i`, `right < i`), which structurally enforces
//     acyclicity (finite DAG/tree) and enables single-pass O(MAX_NODES) evaluation.
//   - Node `node_count - 1` is the tree root.
//   - Uses Kleene 3-valued logic `(val: bool, defined: bool)` so:
//       1) An absent credential in an OR branch (e.g. `KYC AND (Accredited OR Institutional)`
//          when the holder presents KYC + Accredited and does NOT hold Institutional)
//          evaluates to `(false, false)` and still allows the OR to succeed via the
//          satisfied branch.
//       2) A missing credential can NEVER forge a leaf predicate (`OP_NE`, `OP_LE`, etc.)
//          OR a negated subtree (`NOT(Country == 408)`): `NOT(undefined)` stays
//          `(false, false)` rather than flipping to `true`.

use dep::poseidon::poseidon2::Poseidon2;

/// Maximum number of independent credentials composed in one proof.
pub global MAX_CREDENTIALS: u32 = 4;

/// Maximum number of nodes in a boolean evaluation tree (supports depth-4 full
/// binary trees or arbitrarily nested AND/OR/NOT policies up to 15 nodes).
pub global MAX_NODES: u32 = 15;

// Node kinds.
pub global NODE_UNUSED: u8 = 0;
pub global NODE_LEAF: u8 = 1;
pub global NODE_AND: u8 = 2;
pub global NODE_OR: u8 = 3;
pub global NODE_NOT: u8 = 4;

// Leaf predicate operators over a credential's u64 value.
pub global OP_PRESENT: u8 = 0;
pub global OP_EQ: u8 = 1;
pub global OP_NE: u8 = 2;
pub global OP_GE: u8 = 3;
pub global OP_GT: u8 = 4;
pub global OP_LE: u8 = 5;
pub global OP_LT: u8 = 6;
pub global OP_IN_RANGE: u8 = 7;

/// A single node in a post-order boolean evaluation tree.
pub struct TreeNode {
    /// One of `NODE_UNUSED`, `NODE_LEAF`, `NODE_AND`, `NODE_OR`, `NODE_NOT`.
    pub node_type: u8,
    /// Left child node index (for `AND`, `OR`, `NOT`; must be `0` otherwise).
    pub left: u32,
    /// Right child node index (for `AND`, `OR`; must be `0` otherwise).
    pub right: u32,
    /// Credential slot index in `0..MAX_CREDENTIALS` (for `NODE_LEAF`; `0` otherwise).
    pub cred_index: u32,
    /// Predicate operator `OP_PRESENT..=OP_IN_RANGE` (for `NODE_LEAF`; `0` otherwise).
    pub op: u8,
    /// Primary threshold / lower bound for leaf predicates.
    pub threshold: u64,
    /// Upper bound for `OP_IN_RANGE` (`threshold <= value <= threshold_max`).
    pub threshold_max: u64,
}

/// Three-valued Kleene boolean: `(val, defined)`.
/// - `(true, true)`   = proven true
/// - `(false, true)`  = proven false
/// - `(false, false)` = unknown / absent credential
pub struct KleeneBool {
    pub val: bool,
    pub defined: bool,
}

/// Constructs an inactive (`NODE_UNUSED`) tree slot.
pub fn unused_node() -> TreeNode {
    TreeNode {
        node_type: NODE_UNUSED,
        left: 0,
        right: 0,
        cred_index: 0,
        op: 0,
        threshold: 0,
        threshold_max: 0,
    }
}

/// Constructs a leaf node checking a predicate on credential slot `cred_index`.
pub fn leaf_node(cred_index: u32, op: u8, threshold: u64, threshold_max: u64) -> TreeNode {
    TreeNode {
        node_type: NODE_LEAF,
        left: 0,
        right: 0,
        cred_index,
        op,
        threshold,
        threshold_max,
    }
}

/// Constructs a binary `AND` gate over child indices `left` and `right`.
pub fn and_node(left: u32, right: u32) -> TreeNode {
    TreeNode {
        node_type: NODE_AND,
        left,
        right,
        cred_index: 0,
        op: 0,
        threshold: 0,
        threshold_max: 0,
    }
}

/// Constructs a binary `OR` gate over child indices `left` and `right`.
pub fn or_node(left: u32, right: u32) -> TreeNode {
    TreeNode {
        node_type: NODE_OR,
        left,
        right,
        cred_index: 0,
        op: 0,
        threshold: 0,
        threshold_max: 0,
    }
}

/// Constructs a unary `NOT` gate over child index `child`.
pub fn not_node(child: u32) -> TreeNode {
    TreeNode {
        node_type: NODE_NOT,
        left: child,
        right: 0,
        cred_index: 0,
        op: 0,
        threshold: 0,
        threshold_max: 0,
    }
}

/// Evaluates a leaf predicate against a verified credential value.
pub fn eval_leaf_predicate(value: u64, op: u8, threshold: u64, threshold_max: u64) -> bool {
    assert(op <= OP_IN_RANGE);
    if op == OP_PRESENT {
        true
    } else if op == OP_EQ {
        value == threshold
    } else if op == OP_NE {
        value != threshold
    } else if op == OP_GE {
        value >= threshold
    } else if op == OP_GT {
        value > threshold
    } else if op == OP_LE {
        value <= threshold
    } else if op == OP_LT {
        value < threshold
    } else {
        // OP_IN_RANGE: reject inverted range [threshold, threshold_max].
        assert(threshold <= threshold_max);
        (value >= threshold) & (value <= threshold_max)
    }
}

/// Kleene 3-valued conjunction:
///   - `true AND true = true`
///   - `false AND _ = false` (proven false dominates unknown)
///   - otherwise unknown `(false, false)`
fn kleene_and(a: KleeneBool, b: KleeneBool) -> KleeneBool {
    let both_true = (a.defined & a.val) & (b.defined & b.val);
    let either_false = (a.defined & (!a.val)) | (b.defined & (!b.val));
    KleeneBool {
        val: both_true,
        defined: both_true | either_false,
    }
}

/// Kleene 3-valued disjunction:
///   - `true OR _ = true` (proven true dominates unknown, enabling ZK disjunctions
///     where the holder does not possess credentials for the unused OR branch)
///   - `false OR false = false`
///   - otherwise unknown `(false, false)`
fn kleene_or(a: KleeneBool, b: KleeneBool) -> KleeneBool {
    let either_true = (a.defined & a.val) | (b.defined & b.val);
    let both_false = (a.defined & (!a.val)) & (b.defined & (!b.val));
    KleeneBool {
        val: either_true,
        defined: either_true | both_false,
    }
}

/// Kleene 3-valued negation:
///   - `NOT(true) = false`, `NOT(false) = true`
///   - `NOT(unknown) = unknown` (prevents forging negated predicates via absent credentials)
fn kleene_not(a: KleeneBool) -> KleeneBool {
    if a.defined {
        KleeneBool { val: !a.val, defined: true }
    } else {
        KleeneBool { val: false, defined: false }
    }
}

/// Evaluates a post-order boolean tree over `MAX_CREDENTIALS` credentials.
/// Enforces structural well-formedness (bounds, post-order acyclicity, canonical
/// unused slots) and returns `true` iff the root evaluates to proven `true`.
pub fn eval_tree(
    cred_values: [u64; MAX_CREDENTIALS],
    cred_valid: [bool; MAX_CREDENTIALS],
    nodes: [TreeNode; MAX_NODES],
    node_count: u32,
) -> bool {
    assert(node_count >= 1);
    assert(node_count <= MAX_NODES);

    let mut results: [KleeneBool; MAX_NODES] = [KleeneBool { val: false, defined: false }; MAX_NODES];

    for i in 0..MAX_NODES {
        let node = nodes[i];
        let is_active = i < node_count;

        if !is_active {
            // Canonical inactive slot: prevents malleable trailing garbage in public inputs.
            assert(node.node_type == NODE_UNUSED);
            assert(node.left == 0);
            assert(node.right == 0);
            assert(node.cred_index == 0);
            assert(node.op == 0);
            assert(node.threshold == 0);
            assert(node.threshold_max == 0);
        } else {
            assert((node.node_type >= NODE_LEAF) & (node.node_type <= NODE_NOT));

            if node.node_type == NODE_LEAF {
                assert(node.left == 0);
                assert(node.right == 0);
                assert(node.cred_index < MAX_CREDENTIALS);
                let safe_idx = node.cred_index;
                let pred = eval_leaf_predicate(
                    cred_values[safe_idx],
                    node.op,
                    node.threshold,
                    node.threshold_max,
                );
                if cred_valid[safe_idx] {
                    results[i] = KleeneBool { val: pred, defined: true };
                } else {
                    results[i] = KleeneBool { val: false, defined: false };
                }
            } else if node.node_type == NODE_AND {
                assert(node.left < i);
                assert(node.right < i);
                assert(node.cred_index == 0);
                results[i] = kleene_and(results[node.left], results[node.right]);
            } else if node.node_type == NODE_OR {
                assert(node.left < i);
                assert(node.right < i);
                assert(node.cred_index == 0);
                results[i] = kleene_or(results[node.left], results[node.right]);
            } else {
                // NODE_NOT
                assert(node.left < i);
                assert(node.right == 0);
                assert(node.cred_index == 0);
                results[i] = kleene_not(results[node.left]);
            }
        }
    }

    let root = results[node_count - 1];
    root.defined & root.val
}

/// Asserts that the boolean evaluation tree evaluates to proven `true`.
pub fn assert_tree_satisfied(
    cred_values: [u64; MAX_CREDENTIALS],
    cred_valid: [bool; MAX_CREDENTIALS],
    nodes: [TreeNode; MAX_NODES],
    node_count: u32,
) {
    assert(eval_tree(cred_values, cred_valid, nodes, node_count));
}

/// Computes a deterministic Poseidon2 commitment over the entire policy tree
/// so contracts and verifiers can pin a single `Field` policy identifier on-chain.
pub fn hash_policy_tree(nodes: [TreeNode; MAX_NODES], node_count: u32) -> Field {
    assert(node_count >= 1);
    assert(node_count <= MAX_NODES);

    let mut acc: Field = Poseidon2::hash([node_count as Field], 1);
    for i in 0..MAX_NODES {
        let n = nodes[i];
        let node_hash = Poseidon2::hash(
            [
                n.node_type as Field,
                n.left as Field,
                n.right as Field,
                n.cred_index as Field,
                n.op as Field,
                n.threshold as Field,
                n.threshold_max as Field,
            ],
            7,
        );
        acc = Poseidon2::hash([acc, node_hash], 2);
    }
    acc
}

// --- Unit Tests --------------------------------------------------------------

fn make_kyc_and_accredited_or_institutional_tree() -> ([TreeNode; MAX_NODES], u32) {
    // Policy: KYC (slot 0 present) AND (Accredited (slot 1 >= 1_000_000) OR Institutional (slot 2 == 1))
    // Post-order:
    //   0: LEAF(cred=0, PRESENT)
    //   1: LEAF(cred=1, GE 1_000_000)
    //   2: LEAF(cred=2, EQ 1)
    //   3: OR(1, 2)
    //   4: AND(0, 3)  <-- root
    let mut nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    nodes[0] = leaf_node(0, OP_PRESENT, 0, 0);
    nodes[1] = leaf_node(1, OP_GE, 1000000, 0);
    nodes[2] = leaf_node(2, OP_EQ, 1, 0);
    nodes[3] = or_node(1, 2);
    nodes[4] = and_node(0, 3);
    (nodes, 5)
}

#[test]
fn test_kyc_and_accredited_or_institutional_paths() {
    let (nodes, count) = make_kyc_and_accredited_or_institutional_tree();

    // Path 1: KYC + Accredited (Institutional absent!) -> PASS
    assert(eval_tree([42, 1500000, 0, 0], [true, true, false, false], nodes, count));

    // Path 2: KYC + Institutional (Accredited absent!) -> PASS
    assert(eval_tree([42, 0, 1, 0], [true, false, true, false], nodes, count));

    // Path 3: KYC + Accredited below threshold + Institutional valid -> PASS
    assert(eval_tree([42, 500000, 1, 0], [true, true, true, false], nodes, count));

    // Path 4: KYC + Accredited below threshold + Institutional absent -> FAIL
    assert(!eval_tree([42, 999999, 0, 0], [true, true, false, false], nodes, count));

    // Path 5: Accredited + Institutional valid, but KYC absent -> FAIL
    assert(!eval_tree([0, 2000000, 1, 0], [false, true, true, false], nodes, count));
}

#[test]
fn test_grouped_or_institutional_bypass() {
    // Policy: (KYC AND Accredited >= 1_000_000) OR Institutional == 1
    // Post-order:
    //   0: LEAF(0, PRESENT)
    //   1: LEAF(1, GE 1_000_000)
    //   2: AND(0, 1)
    //   3: LEAF(2, EQ 1)
    //   4: OR(2, 3)
    let mut nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    nodes[0] = leaf_node(0, OP_PRESENT, 0, 0);
    nodes[1] = leaf_node(1, OP_GE, 1000000, 0);
    nodes[2] = and_node(0, 1);
    nodes[3] = leaf_node(2, OP_EQ, 1, 0);
    nodes[4] = or_node(2, 3);

    // Institutional partner alone (slots 0 & 1 absent) -> PASS
    assert(eval_tree([0, 0, 1, 0], [false, false, true, false], nodes, 5));
    // KYC + Accredited (slot 2 absent) -> PASS
    assert(eval_tree([42, 1000000, 0, 0], [true, true, false, false], nodes, 5));
    // KYC alone -> FAIL
    assert(!eval_tree([42, 0, 0, 0], [true, false, false, false], nodes, 5));
}

#[test]
fn test_nested_three_level_tree_with_not_and_range() {
    // Policy:
    //   (Age in [21, 120] AND NOT (Country == 408))
    //   AND (Income >= 200000 OR Funds > 1000000)
    // Slots: 0=age, 1=country, 2=income, 3=funds
    // Post-order:
    //   0: LEAF(0, IN_RANGE [21, 120])
    //   1: LEAF(1, EQ 408)
    //   2: NOT(1)
    //   3: AND(0, 2)
    //   4: LEAF(2, GE 200000)
    //   5: LEAF(3, GT 1000000)
    //   6: OR(4, 5)
    //   7: AND(3, 6)
    let mut nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    nodes[0] = leaf_node(0, OP_IN_RANGE, 21, 120);
    nodes[1] = leaf_node(1, OP_EQ, 408, 0);
    nodes[2] = not_node(1);
    nodes[3] = and_node(0, 2);
    nodes[4] = leaf_node(2, OP_GE, 200000, 0);
    nodes[5] = leaf_node(3, OP_GT, 1000000, 0);
    nodes[6] = or_node(4, 5);
    nodes[7] = and_node(3, 6);

    // Valid: age=21, country=840 (!= 408), income=200000, funds absent -> PASS
    assert(eval_tree([21, 840, 200000, 0], [true, true, true, false], nodes, 8));
    // Valid via funds branch: age=35, country=826, income absent, funds=1000001 -> PASS
    assert(eval_tree([35, 826, 0, 1000001], [true, true, false, true], nodes, 8));
    // Boundary: funds == 1000000 (strict GT fails) -> FAIL
    assert(!eval_tree([35, 826, 0, 1000000], [true, true, false, true], nodes, 8));
    // Sanctioned country 408 -> NOT(true) = false -> FAIL
    assert(!eval_tree([35, 408, 500000, 0], [true, true, true, false], nodes, 8));
    // SOUNDNESS CHECK: Country credential ABSENT cannot satisfy NOT(Country == 408)!
    assert(!eval_tree([35, 0, 500000, 0], [true, false, true, false], nodes, 8));
    // Underage 20 -> FAIL
    assert(!eval_tree([20, 840, 500000, 0], [true, true, true, false], nodes, 8));
}

#[test]
fn test_all_leaf_predicate_operators() {
    assert(eval_leaf_predicate(100, OP_PRESENT, 0, 0));
    assert(eval_leaf_predicate(100, OP_EQ, 100, 0));
    assert(!eval_leaf_predicate(101, OP_EQ, 100, 0));
    assert(eval_leaf_predicate(99, OP_NE, 100, 0));
    assert(!eval_leaf_predicate(100, OP_NE, 100, 0));
    assert(eval_leaf_predicate(100, OP_GE, 100, 0));
    assert(!eval_leaf_predicate(99, OP_GE, 100, 0));
    assert(eval_leaf_predicate(101, OP_GT, 100, 0));
    assert(!eval_leaf_predicate(100, OP_GT, 100, 0));
    assert(eval_leaf_predicate(100, OP_LE, 100, 0));
    assert(!eval_leaf_predicate(101, OP_LE, 100, 0));
    assert(eval_leaf_predicate(99, OP_LT, 100, 0));
    assert(!eval_leaf_predicate(100, OP_LT, 100, 0));
    assert(eval_leaf_predicate(50, OP_IN_RANGE, 50, 100));
    assert(eval_leaf_predicate(100, OP_IN_RANGE, 50, 100));
    assert(!eval_leaf_predicate(49, OP_IN_RANGE, 50, 100));
    assert(!eval_leaf_predicate(101, OP_IN_RANGE, 50, 100));
}

#[test]
fn test_policy_hash_deterministic_and_sensitive() {
    let (nodes_a, count_a) = make_kyc_and_accredited_or_institutional_tree();
    let (mut nodes_b, count_b) = make_kyc_and_accredited_or_institutional_tree();

    let h1 = hash_policy_tree(nodes_a, count_a);
    let h2 = hash_policy_tree(nodes_a, count_a);
    assert(h1 == h2);

    // Changing a single threshold must produce a different policy hash.
    nodes_b[1].threshold = 2000000;
    let h3 = hash_policy_tree(nodes_b, count_b);
    assert(h1 != h3);
}

#[test(should_fail)]
fn test_zero_node_count_rejected() {
    let nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    let _ = eval_tree([0; 4], [false; 4], nodes, 0);
}

#[test(should_fail)]
fn test_forward_reference_cycle_rejected() {
    let mut nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    nodes[0] = and_node(0, 1); // Invalid: left == i and right > i!
    nodes[1] = leaf_node(0, OP_PRESENT, 0, 0);
    let _ = eval_tree([1, 0, 0, 0], [true, false, false, false], nodes, 2);
}

#[test(should_fail)]
fn test_trailing_non_unused_node_rejected() {
    let mut nodes: [TreeNode; MAX_NODES] = [unused_node(); MAX_NODES];
    nodes[0] = leaf_node(0, OP_PRESENT, 0, 0);
    nodes[1] = leaf_node(1, OP_PRESENT, 0, 0); // Trailing active node beyond node_count=1!
    let _ = eval_tree([1, 1, 0, 0], [true, true, false, false], nodes, 1);
}

#[test(should_fail)]
fn test_inverted_range_predicate_rejected() {
    let _ = eval_leaf_predicate(50, OP_IN_RANGE, 100, 50);
}
