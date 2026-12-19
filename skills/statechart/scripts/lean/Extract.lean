/-
SPDX-License-Identifier: MIT
Copyright (c) 2026 Lauren Tan
Adapted for native OMC from pstack at c6a1d764ee9eb0308ee099e17c04e566c76128b9.
Source: skills/statechart/scripts/lean/Extract.lean
The MIT license is reproduced in ir.ts.
-/
import Lean

open Lean Elab

private def kindStr : ConstantInfo → String
  | .axiomInfo _ => "axiom"
  | .defnInfo _ => "def"
  | .thmInfo _ => "theorem"
  | .opaqueInfo _ => "opaque"
  | .quotInfo _ => "quot"
  | .inductInfo _ => "inductive"
  | .ctorInfo _ => "constructor"
  | .recInfo _ => "recursor"

private structure SorryHit where
  synthetic : Bool
  at? : Option (Nat × Nat)

private structure ScanState where
  visited : Std.HashSet Expr := {}
  uses : NameSet := {}
  sorries : Array SorryHit := #[]

private partial def scanExprAux (e : Expr) : StateM ScanState Unit := do
  if (← get).visited.contains e then return
  modify fun s => { s with visited := s.visited.insert e }
  if e.isAppOf ``sorryAx then
    modify fun s => { s with uses := s.uses.insert ``sorryAx }
    let args := e.getAppArgs
    let syn := if args.size ≥ 2 then args[1]!.isConstOf ``Bool.true else false
    if let some view := Meta.isLabeledSorry? e then
      let at? := view.module?.map fun loc => (loc.range.pos.line, loc.range.pos.column)
      modify fun s => { s with sorries := s.sorries.push { synthetic := syn, at? } }
      if args.size ≥ 1 then
        match args[0]! with
        | .forallE _ _ body _ => scanExprAux body
        | ty => scanExprAux ty
      for i in [3:args.size] do
        scanExprAux args[i]!
    else
      modify fun s => { s with sorries := s.sorries.push { synthetic := syn, at? := none } }
      if args.size ≥ 1 then
        scanExprAux args[0]!
      for i in [2:args.size] do
        scanExprAux args[i]!
    return
  match e with
  | .const c _ =>
    if c == ``sorryAx then
      modify fun s => {
        s with
        uses := s.uses.insert ``sorryAx
        sorries := s.sorries.push { synthetic := false, at? := none }
      }
    else
      modify fun s => { s with uses := s.uses.insert c }
  | .app f a =>
    scanExprAux f
    scanExprAux a
  | .lam _ d b _ =>
    scanExprAux d
    scanExprAux b
  | .forallE _ d b _ =>
    scanExprAux d
    scanExprAux b
  | .letE _ t v b _ =>
    scanExprAux t
    scanExprAux v
    scanExprAux b
  | .mdata _ b =>
    scanExprAux b
  | .proj typeName _ b =>
    modify fun s => { s with uses := s.uses.insert typeName }
    scanExprAux b
  | _ => pure ()

private def scanConstant (ci : ConstantInfo) : NameSet × Array SorryHit :=
  let m : StateM ScanState Unit := do
    scanExprAux ci.type
    if let some v := ci.value? (allowOpaque := true) then
      scanExprAux v
    match ci with
    | .inductInfo i =>
      for c in i.ctors do
        modify fun s => { s with uses := s.uses.insert c }
    | .ctorInfo c =>
      modify fun s => { s with uses := s.uses.insert c.induct }
    | .recInfo r =>
      for n in r.all do
        modify fun s => { s with uses := s.uses.insert n }
    | _ => pure ()
  let (_, st) := m.run {}
  (st.uses, st.sorries)

private def isCompilerGeneratedThm (env : Environment) (n : Name) : CoreM Bool := do
  let u := privateToUserName n
  if u.hasMacroScopes then return true
  if isReservedName env u then return true
  if isAuxRecursor env n then return true
  if isNoConfusion env n then return true
  if Meta.isMatcherCore env n then return true
  if ← Lean.isProjectionFn n then return true
  if let .str parent s := u then
    if env.isConstructor parent && s ∈ ["injEq", "inj", "sizeOf_spec", "elim", "noConfusion"] then
      return true
    if let some (.inductInfo _) := env.find? parent then
      if s.startsWith "brecOn_" || s.startsWith "below_" then return true
      if s ∈ [casesOnSuffix, recOnSuffix, brecOnSuffix, belowSuffix,
          "ndrec", "ndrecOn", "noConfusionType", "noConfusion", "ofNat", "toCtorIdx", "ctorIdx",
          "ctorElim", "ctorElimType"] then
        return true
  return false

private def isAuxOrGenerated (env : Environment) (n : Name) : CoreM Bool := do
  let u := privateToUserName n
  if u.isInternalDetail then return true
  if ← isAutoDeclOrPrivate_Internal u then return true
  if isAuxRecursor env n then return true
  if isNoConfusion env n then return true
  if Meta.isMatcherCore env n then return true
  if ← Lean.isProjectionFn n then return true
  return false

private def classifyDecl (env : Environment) (target : Name) (n : Name) (ci : ConstantInfo)
    : CoreM (Bool × Bool) := do
  if ci matches .axiomInfo _ then
    return (true, false)
  if ci matches .ctorInfo _ | .recInfo _ | .quotInfo _ then
    return (false, false)
  let ranges ← findDeclarationRanges? n
  if n == target then
    return (true, false)
  if ranges.isNone then
    return (false, false)
  match ci with
  | .thmInfo _ =>
    if ← isCompilerGeneratedThm env n then
      return (false, false)
    return (true, false)
  | .defnInfo _ | .opaqueInfo _ | .inductInfo _ =>
    if ← isAuxOrGenerated env n then
      return (false, false)
    return (false, true)
  | _ => return (false, false)

private def ppType (env : Environment) (e : Expr) : IO String := do
  try
    let fmt ← ((PrettyPrinter.ppExpr e : MetaM Format).run' : CoreM Format).toIO'
      { fileName := "<statechart>", fileMap := default } { env }
    return fmt.pretty 80
  catch _ =>
    return toString e

private def spanToJson (sLine sCol eLine eCol : Nat) : Json :=
  Json.mkObj [
    ("line", toJson sLine),
    ("column", toJson sCol),
    ("endLine", toJson eLine),
    ("endColumn", toJson eCol)
  ]

private def placeToJson (line col : Nat) : Json :=
  Json.mkObj [("line", toJson line), ("column", toJson col)]

private def resolveTarget (env : Environment) (query : String) : CoreM (Except String Name) := do
  let localDecls := env.constants.foldStage2 (fun acc n ci => acc.push (n, ci)) #[]
  let mut exact : Array Name := #[]
  let mut suffix : Array Name := #[]
  let mut candidates : Array String := #[]
  for (n, ci) in localDecls do
    let u := privateToUserName n
    let fullStr := n.toString
    let userStr := u.toString
    if fullStr == query || userStr == query then
      exact := exact.push n
    let isCandidate ←
      if ci matches .thmInfo _ then
        let ranges ← findDeclarationRanges? n
        pure (ranges.isSome && !(← isCompilerGeneratedThm env n))
      else if ci matches .axiomInfo _ then
        pure true
      else
        pure false
    if isCandidate then
      candidates := candidates.push userStr
      if userStr.endsWith ("." ++ query) then
        suffix := suffix.push n
  if exact.size == 1 then
    return .ok exact[0]!
  if exact.size > 1 then
    let shown := exact.toList.map Name.toString |>.mergeSort (· < ·)
    return .error s!"ambiguous theorem name '{query}': {", ".intercalate shown}"
  if suffix.size == 1 then
    return .ok suffix[0]!
  if suffix.size > 1 then
    let shown := suffix.toList.map (fun n => (privateToUserName n).toString) |>.mergeSort (· < ·)
    return .error s!"ambiguous theorem name '{query}': {", ".intercalate shown}"
  let sorted := candidates.toList.eraseDups.mergeSort (· < ·)
  let preview := if sorted.isEmpty then "(none)" else ", ".intercalate (sorted.take 20)
  return .error s!"theorem '{query}' not found. Candidates: {preview}"

private def rangeContained (outer inner : Syntax.Range) : Bool :=
  outer.start.byteIdx ≤ inner.start.byteIdx && inner.stop.byteIdx ≤ outer.stop.byteIdx

private def inAnyRange (ranges : Array Syntax.Range) (r : Syntax.Range) : Bool :=
  ranges.any (fun outer => rangeContained outer r)

private partial def unwrapParenTerm (stx : Syntax) : Syntax :=
  if stx.getKind == ``Lean.Parser.Term.paren && stx.getNumArgs == 3 then
    let inner := stx.getArg 1
    if inner.getKind == ``Lean.Parser.Term.byTactic
        || inner.getKind == ``Lean.Parser.Term.structInst
        || inner.getKind == ``Lean.Parser.Term.paren then
      unwrapParenTerm inner
    else
      stx
  else
    stx

private partial def extractStructFieldEntries (stx : Syntax)
    (acc : Array (List Name × Option Syntax) := #[]) : Array (List Name × Option Syntax) :=
  let kind := stx.getKind
  if kind == ``Lean.Parser.Term.structInstField then
    let path : List Name :=
      if stx.getNumArgs > 0 then
        let lval := stx.getArg 0
        if lval.getKind == ``Lean.Parser.Term.structInstLVal && lval.getNumArgs >= 2
            && (lval.getArg 1).getNumArgs == 0 then
          match lval.getArg 0 with
          | .ident _ _ fn _ => fn.eraseMacroScopes.components
          | _ => []
        else
          []
      else
        []
    let nested? : Option Syntax :=
      if stx.getNumArgs > 1 then
        (stx.getArg 1).getArgs.foldl (init := none) fun found arg =>
          match found with
          | some s => some s
          | none =>
            if arg.getKind == ``Lean.Parser.Term.structInstFieldDef && arg.getNumArgs > 0 then
              let rhs := unwrapParenTerm (arg.getArg (arg.getNumArgs - 1))
              if rhs.getKind == ``Lean.Parser.Term.structInst && rhs.getNumArgs >= 4 then
                some (rhs.getArg 2)
              else
                none
            else
              none
      else
        none
    acc.push (path, nested?)
  else if kind == ``Lean.Parser.Term.structInstFields || kind == `null then
    stx.getArgs.foldl (init := acc) fun a arg => extractStructFieldEntries arg a
  else
    acc

private def projectFieldType (sName : Name) (dummy : Expr) (f : Name) : MetaM (Option Expr) := do
  try
    let proj ← Meta.mkProjection dummy f
    return some (← Meta.inferType proj)
  catch _ =>
    let env ← getEnv
    match findField? env sName f with
    | none => return none
    | some parentStruct =>
      match getPathToBaseStructure? env parentStruct sName with
      | none => return none
      | some basePath =>
        try
          let mut cur := dummy
          for projFn in basePath do
            cur ← Meta.mkAppM projFn #[cur]
          let proj ← Meta.mkProjection cur f
          return some (← Meta.inferType proj)
        catch _ =>
          return none

private partial def hasMissingStructFields (expectedType : Expr)
    (entries : Array (List Name × Option Syntax)) : MetaM Bool := do
  Meta.forallTelescopeReducing expectedType fun _ ret => do
    let ret ← Meta.whnf ret
    let some sName := ret.getAppFn.constName? | return false
    let env ← getEnv
    if !isStructure env sName then return false
    let allFields := getStructureFieldsFlattened env sName (includeSubobjectFields := false)
    let dummy ← Meta.mkFreshExprMVar ret
    let mut covered : NameSet := {}
    let mut dottedGroups : Std.HashMap Name (Array (List Name × Option Syntax)) := {}
    let markField (cov : NameSet) (f : Name) : NameSet :=
      match isSubobjectField? env sName f with
      | some parentStruct =>
        (getStructureFieldsFlattened env parentStruct (includeSubobjectFields := false)).foldl
          (init := cov) fun acc pf => acc.insert pf
      | none => cov.insert f
    for (path, nested?) in entries do
      match path with
      | [f] =>
        if let some nestedFieldsStx := nested? then
          match ← projectFieldType sName dummy f with
          | some ft =>
            if ← hasMissingStructFields ft (extractStructFieldEntries nestedFieldsStx) then
              return true
          | none => return true
        covered := markField covered f
      | f :: rest =>
        let prev := dottedGroups.getD f #[]
        dottedGroups := dottedGroups.insert f (prev.push (rest, nested?))
      | [] => return true
    for (f, subEntries) in dottedGroups.toArray do
      match ← projectFieldType sName dummy f with
      | some ft =>
        if ← hasMissingStructFields ft subEntries then
          return true
        covered := markField covered f
      | none => return true
    return allFields.any (!covered.contains ·)

mutual
private partial def collectTermBodyParts (rhs : Syntax) (exactByAcc : Array Syntax.Range)
    (hasTermPart : Bool) : Array Syntax.Range × Bool :=
  let t := unwrapParenTerm rhs
  if t.getKind == ``Lean.Parser.Term.byTactic then
    match t.getRange? (canonicalOnly := true) with
    | some r => (exactByAcc.push r, hasTermPart)
    | none => (exactByAcc, true)
  else if t.getKind == ``Lean.Parser.Term.structInst && t.getNumArgs >= 4 then
    let hasWith := (t.getArg 1).getNumArgs > 0
    let ellipsisNode := t.getArg 3
    let hasEllipsis := ellipsisNode.getNumArgs > 0 && (ellipsisNode.getArg 0).getNumArgs > 0
    collectStructInstFields (t.getArg 2) exactByAcc (hasTermPart || hasWith || hasEllipsis)
  else
    (exactByAcc, true)

private partial def collectStructInstFields (stx : Syntax) (exactByAcc : Array Syntax.Range)
    (hasTermPart : Bool) : Array Syntax.Range × Bool :=
  let kind := stx.getKind
  if kind == ``Lean.Parser.Term.structInstField then
    let init : Bool × Array Syntax.Range × Bool := (false, exactByAcc, hasTermPart)
    let (handled, acc, termFlag) :=
      if stx.getNumArgs > 1 then
        (stx.getArg 1).getArgs.foldl (init := init) fun (h, a, tp) arg =>
          let ak := arg.getKind
          if ak == ``Lean.Parser.Term.structInstFieldDef && arg.getNumArgs > 0 then
            let (a', tp') := collectTermBodyParts (arg.getArg (arg.getNumArgs - 1)) a tp
            (true, a', tp')
          else if ak == ``Lean.Parser.Term.structInstFieldEqns then
            let (a', tp', _) := collectMatchAltParts arg a tp #[]
            (true, a', tp')
          else
            (h, a, tp)
      else
        init
    if handled then (acc, termFlag) else (acc, true)
  else if kind == ``Lean.Parser.Term.structInstFields || kind == `null then
    stx.getArgs.foldl (init := (exactByAcc, hasTermPart)) fun (a, tp) arg =>
      collectStructInstFields arg a tp
  else if !stx.isAtom then
    (exactByAcc, true)
  else
    (exactByAcc, hasTermPart)

private partial def collectMatchAltParts (stx : Syntax) (exactByAcc : Array Syntax.Range)
    (hasTermPart : Bool) (structRoots : Array Syntax)
    : Array Syntax.Range × Bool × Array Syntax :=
  let kind := stx.getKind
  if kind == ``Lean.Parser.Term.matchAlt then
    let numArgs := stx.getNumArgs
    if numArgs > 0 then
      let rhs := unwrapParenTerm (stx.getArg (numArgs - 1))
      let (a', tp') := collectTermBodyParts rhs exactByAcc hasTermPart
      let sr' :=
        if rhs.getKind == ``Lean.Parser.Term.structInst && rhs.getNumArgs >= 4 then
          structRoots.push (rhs.getArg 2)
        else
          structRoots
      (a', tp', sr')
    else
      (exactByAcc, true, structRoots)
  else if kind == ``Lean.Parser.Term.match || kind == ``Lean.Parser.Term.byTactic then
    (exactByAcc, hasTermPart, structRoots)
  else
    stx.getArgs.foldl (init := (exactByAcc, hasTermPart, structRoots)) fun (a, tp, sr) arg =>
      collectMatchAltParts arg a tp sr
end

private partial def collectBodySpans (targetRange : Syntax.Range) (stx : Syntax)
    (bodyAcc termAcc exactByAcc : Array Syntax.Range) (hasTermPart : Bool)
    (structRoots : Array Syntax)
    : Array Syntax.Range × Array Syntax.Range × Array Syntax.Range × Bool × Array Syntax :=
  let kind := stx.getKind
  if kind == ``Lean.Parser.Term.whereDecls then
    (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots)
  else
    let (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots) :=
      match stx.getRange? (canonicalOnly := true) with
      | some r =>
        if rangeContained targetRange r then
          if kind == ``Lean.Parser.Command.declValSimple then
            let (exactByAcc, hasTermPart, structRoots) :=
              if stx.getNumArgs > 1 then
                let rhs := unwrapParenTerm (stx.getArg 1)
                if rhs.getKind == ``Lean.Parser.Term.byTactic then
                  let (e', tp') := collectTermBodyParts rhs exactByAcc hasTermPart
                  (e', tp', structRoots)
                else if rhs.getKind == ``Lean.Parser.Term.structInst && rhs.getNumArgs >= 4 then
                  let (e', tp') := collectTermBodyParts rhs exactByAcc hasTermPart
                  (e', tp', structRoots.push (rhs.getArg 2))
                else
                  (exactByAcc, hasTermPart, structRoots)
              else
                (exactByAcc, hasTermPart, structRoots)
            (bodyAcc.push r, termAcc, exactByAcc, hasTermPart, structRoots)
          else if kind == ``Lean.Parser.Command.declValEqns then
            let (e', tp', sr') := collectMatchAltParts stx exactByAcc hasTermPart structRoots
            (bodyAcc.push r, termAcc, e', tp', sr')
          else if kind == ``Lean.Parser.Command.whereStructInst then
            let (e', tp', sr') :=
              if stx.getNumArgs > 1 then
                let fieldsStx := stx.getArg 1
                let (e', tp') := collectStructInstFields fieldsStx exactByAcc hasTermPart
                (e', tp', structRoots.push fieldsStx)
              else
                (exactByAcc, hasTermPart, structRoots)
            (bodyAcc.push r, termAcc, e', tp', sr')
          else if kind == ``Lean.Parser.Termination.decreasingBy then
            (bodyAcc, termAcc.push r, exactByAcc, hasTermPart, structRoots)
          else
            (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots)
        else
          (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots)
      | none => (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots)
    stx.getArgs.foldl
      (init := (bodyAcc, termAcc, exactByAcc, hasTermPart, structRoots))
      fun (b, t, e, tp, sr) arg => collectBodySpans targetRange arg b t e tp sr

private def isIdentChar (c : Char) : Bool :=
  c.isAlphanum || c == '_' || c == '\'' || c == '.'

private def listStartsWith (needle haystack : List Char) : Bool :=
  match needle, haystack with
  | [], _ => true
  | _ :: _, [] => false
  | n :: ns, h :: hs => n == h && listStartsWith ns hs

private def containsNameWord (haystack needle : String) : Bool :=
  if needle.isEmpty then false
  else
    let n := needle.toList
    let nLen := n.length
    let rec go (prevIdent : Bool) (rem : List Char) : Bool :=
      match rem with
      | [] => false
      | c :: cs =>
        if !prevIdent && listStartsWith n rem then
          match rem.drop nLen with
          | [] => true
          | next :: _ => if !isIdentChar next then true else go (isIdentChar c) cs
        else
          go (isIdentChar c) cs
    go false haystack.toList

private partial def findMutualRange (targetRange : Syntax.Range) (stx : Syntax)
    : Option Syntax.Range :=
  let here? :=
    if stx.getKind == ``Lean.Parser.Command.mutual then
      match stx.getRange? (canonicalOnly := true) with
      | some r => if rangeContained r targetRange then some r else none
      | none => none
    else none
  match here? with
  | some r => some r
  | none =>
    stx.getArgs.foldl (init := none) fun acc arg =>
      match acc with
      | some r => some r
      | none => findMutualRange targetRange arg

private structure RawRoot where
  goal : MVarId
  whereKind : String
  ctx : ContextInfo
  mctxBefore : MetavarContext
  mctxAfter : MetavarContext

private structure RawEvent where
  ti : TacticInfo
  ctx : ContextInfo
  range : Syntax.Range
  names : Array Name
  children : Array RawEvent
  rootMCtxAfter : MetavarContext

private def normalizeSpace (s : String) : String :=
  let parts := s.split Char.isWhitespace |>.toList.map (·.toString) |>.filter (!·.isEmpty)
  " ".intercalate parts

private def sliceInput (input : String) (sPos ePos : String.Pos.Raw) : String :=
  if sPos.byteIdx ≤ ePos.byteIdx && ePos.byteIdx ≤ input.utf8ByteSize then
    String.Pos.Raw.extract input sPos ePos
  else
    ""

private def elideStepText (input : String) (fileMap : FileMap) (range : Syntax.Range)
    (children : Array RawEvent) : String :=
  let startLine := (fileMap.toPosition range.start).line
  let endLine := (fileMap.toPosition range.stop).line
  let full := sliceInput input range.start range.stop
  if startLine == endLine then
    normalizeSpace full
  else
    let earliest? := children.foldl (init := none) fun acc ch =>
      if ch.range.start.byteIdx > range.start.byteIdx then
        match acc with
        | none => some ch.range.start
        | some p => some (if ch.range.start.byteIdx < p.byteIdx then ch.range.start else p)
      else acc
    match earliest? with
    | some cStart =>
      let prefixText := sliceInput input range.start cStart
      let lines := prefixText.splitOn "\n" |>.map (·.trimAscii.toString) |>.filter (!·.isEmpty)
      let trimmed :=
        match lines with
        | [] => normalizeSpace (full.splitOn "\n" |>.headD full)
        | first :: _ =>
          let clean :=
            if first.endsWith "|" then first.dropEnd 1 |>.trimAscii.toString
            else if first.endsWith "·" then first.dropEnd 1 |>.trimAscii.toString
            else first
          if clean.isEmpty then normalizeSpace (full.splitOn "\n" |>.headD full)
          else normalizeSpace clean
      trimmed
    | none => normalizeSpace full

private def isAssignedOrDelayed (mctx : MetavarContext) (m : MVarId) : Bool :=
  mctx.eAssignment.contains m || mctx.dAssignment.contains m

private structure ReachState where
  visitedExpr : Std.HashSet Expr := {}
  visitedMVar : Std.HashSet MVarId := {}
  found : Array MVarId := #[]

private partial def reachExpr (mctx : MetavarContext) (goalSet : Std.HashSet MVarId)
    (start : MVarId) (e : Expr) : StateM ReachState Unit := do
  if (← get).visitedExpr.contains e then return
  modify fun s => { s with visitedExpr := s.visitedExpr.insert e }
  match e with
  | .mvar m =>
    if m == start || (← get).visitedMVar.contains m then return
    modify fun s => { s with visitedMVar := s.visitedMVar.insert m }
    if goalSet.contains m then
      modify fun s => { s with found := s.found.push m }
      return
    if let some val := mctx.eAssignment.find? m then
      reachExpr mctx goalSet start val
    else if let some d := mctx.dAssignment.find? m then
      reachExpr mctx goalSet start (mkMVar d.mvarIdPending)
  | .app f a =>
    reachExpr mctx goalSet start f
    reachExpr mctx goalSet start a
  | .lam _ d b _ =>
    reachExpr mctx goalSet start d
    reachExpr mctx goalSet start b
  | .forallE _ d b _ =>
    reachExpr mctx goalSet start d
    reachExpr mctx goalSet start b
  | .letE _ t v b _ =>
    reachExpr mctx goalSet start t
    reachExpr mctx goalSet start v
    reachExpr mctx goalSet start b
  | .mdata _ b =>
    reachExpr mctx goalSet start b
  | .proj _ _ b =>
    reachExpr mctx goalSet start b
  | _ => pure ()

private def reachGoals (mctx : MetavarContext) (goalSet : Std.HashSet MVarId) (start : MVarId)
    : Array MVarId :=
  let m : StateM ReachState Unit := do
    if let some val := mctx.eAssignment.find? start then
      reachExpr mctx goalSet start val
    else if let some d := mctx.dAssignment.find? start then
      reachExpr mctx goalSet start (mkMVar d.mvarIdPending)
  let (_, st) := m.run {}
  st.found

private structure DirectScanState where
  visitedExpr : Std.HashSet Expr := {}
  visitedMVar : Std.HashSet MVarId := {}
  consts : NameSet := {}
  hasSyntheticSorry : Bool := false
  hasUserSorry : Bool := false

private partial def directScanExpr (mctx : MetavarContext) (goalSet : Std.HashSet MVarId)
    (start : MVarId) (e : Expr) : StateM DirectScanState Unit := do
  if (← get).visitedExpr.contains e then return
  modify fun s => { s with visitedExpr := s.visitedExpr.insert e }
  if e.isAppOf ``sorryAx then
    let args := e.getAppArgs
    let syn := if args.size ≥ 2 then args[1]!.isConstOf ``Bool.true else false
    modify fun s => {
      s with
      consts := s.consts.insert ``sorryAx
      hasSyntheticSorry := s.hasSyntheticSorry || syn
      hasUserSorry := s.hasUserSorry || !syn
    }
    return
  match e with
  | .const c _ =>
    if c == ``sorryAx then
      modify fun s => { s with consts := s.consts.insert ``sorryAx, hasUserSorry := true }
    else
      modify fun s => { s with consts := s.consts.insert c }
  | .mvar m =>
    if m == start || (← get).visitedMVar.contains m then return
    modify fun s => { s with visitedMVar := s.visitedMVar.insert m }
    if goalSet.contains m then return
    if let some val := mctx.eAssignment.find? m then
      directScanExpr mctx goalSet start val
    else if let some d := mctx.dAssignment.find? m then
      directScanExpr mctx goalSet start (mkMVar d.mvarIdPending)
  | .app f a =>
    directScanExpr mctx goalSet start f
    directScanExpr mctx goalSet start a
  | .lam _ d b _ =>
    directScanExpr mctx goalSet start d
    directScanExpr mctx goalSet start b
  | .forallE _ d b _ =>
    directScanExpr mctx goalSet start d
    directScanExpr mctx goalSet start b
  | .letE _ t v b _ =>
    directScanExpr mctx goalSet start t
    directScanExpr mctx goalSet start v
    directScanExpr mctx goalSet start b
  | .mdata _ b =>
    directScanExpr mctx goalSet start b
  | .proj typeName _ b =>
    modify fun s => { s with consts := s.consts.insert typeName }
    directScanExpr mctx goalSet start b
  | _ => pure ()

private partial def isEffectivelyOpen (mctx : MetavarContext) (seen : Std.HashSet MVarId)
    (m : MVarId) : Bool :=
  if seen.contains m then true
  else if mctx.eAssignment.contains m then false
  else match mctx.dAssignment.find? m with
  | some d => isEffectivelyOpen mctx (seen.insert m) d.mvarIdPending
  | none => true

private def classifyGoalFinal (mctx : MetavarContext) (goalSet : Std.HashSet MVarId) (m : MVarId)
    : String × Option String :=
  if (mctx.findDecl? m).isNone then
    ("gone", none)
  else if isEffectivelyOpen mctx {} m then
    ("open", none)
  else
    let action : StateM DirectScanState Unit := do
      if let some val := mctx.eAssignment.find? m then
        directScanExpr mctx goalSet m val
      else if let some d := mctx.dAssignment.find? m then
        directScanExpr mctx goalSet m (mkMVar d.mvarIdPending)
    let (_, st) := action.run {}
    if st.hasSyntheticSorry then
      ("assigned", some "error")
    else if st.hasUserSorry then
      ("assigned", some "sorry")
    else
      ("assigned", some "proof")

private def directStepConsts (mctx : MetavarContext) (goalSet : Std.HashSet MVarId)
    (assigned : Array MVarId) : NameSet :=
  let action : StateM DirectScanState Unit := do
    for m in assigned do
      if let some val := mctx.eAssignment.find? m then
        directScanExpr mctx goalSet m val
      else if let some d := mctx.dAssignment.find? m then
        directScanExpr mctx goalSet m (mkMVar d.mvarIdPending)
  let (_, st) := action.run {}
  st.consts

private def inferRootWhere (exactBodyBySpans termSpans : Array Syntax.Range)
    (range : Syntax.Range) : String :=
  if inAnyRange termSpans range then
    "termination"
  else if exactBodyBySpans.any (fun b => b.start == range.start && b.stop == range.stop) then
    "body"
  else
    "term"

private structure TreeWalkCtx where
  target : Name
  input : String
  tacticKinds : Parser.SyntaxNodeKindSet
  exactBodyBySpans : Array Syntax.Range
  termSpans : Array Syntax.Range
  allAllowedSpans : Array Syntax.Range
  localAliases : Std.HashMap Name (Array Name)

private structure TreeWalkState where
  roots : Array RawRoot := #[]

private partial def walkInfoTree (w : TreeWalkCtx) (ctx? : Option ContextInfo)
    (rootMCtx? : Option MetavarContext) (collectNames : Bool) (tree : InfoTree)
    : StateM TreeWalkState (Array RawEvent × Array Name) := do
  match tree with
  | .context pci sub =>
    walkInfoTree w (pci.mergeIntoOuter? ctx?) rootMCtx? collectNames sub
  | .hole _ =>
    return (#[], #[])
  | .node info children =>
    match info with
    | .ofTacticInfo ti =>
      let isTarget := (ctx?.bind (·.parentDecl?)) == some w.target
      let range? := ti.stx.getRange? (canonicalOnly := true)
      match ctx?, range? with
      | some ctx, some range =>
        if isTarget && inAnyRange w.allAllowedSpans range then
          let kind := ti.stx.getKind
          if rootMCtx?.isNone && (kind == ``Lean.Parser.Term.byTactic
              || (inAnyRange w.termSpans range && (kind == ``Lean.Parser.Termination.decreasingBy
                  || w.tacticKinds.contains kind))) then
            let whereKind := inferRootWhere w.exactBodyBySpans w.termSpans range
            for g in ti.goalsBefore do
              modify fun s => {
                s with
                roots := s.roots.push {
                  goal := g
                  whereKind
                  ctx
                  mctxBefore := ti.mctxBefore
                  mctxAfter := ti.mctxAfter
                }
              }
            let mut evs : Array RawEvent := #[]
            for ch in children do
              let (cEvs, _) ← walkInfoTree w ctx? (some ti.mctxAfter) false ch
              evs := evs ++ cEvs
            if w.tacticKinds.contains kind then
              return (#[{
                ti
                ctx
                range
                names := #[]
                children := evs
                rootMCtxAfter := ti.mctxAfter
              }], #[])
            return (evs, #[])
          else if let some rMCtx := rootMCtx? then
            if w.tacticKinds.contains kind then
              let mut cEvs : Array RawEvent := #[]
              let mut cNames : Array Name := #[]
              for ch in children do
                let (es, ns) ← walkInfoTree w ctx? rootMCtx? true ch
                cEvs := cEvs ++ es
                cNames := cNames ++ ns
              return (#[{
                ti
                ctx
                range
                names := cNames
                children := cEvs
                rootMCtxAfter := rMCtx
              }], #[])
        let mut evs : Array RawEvent := #[]
        let mut names : Array Name := #[]
        for ch in children do
          let (es, ns) ← walkInfoTree w ctx? rootMCtx? collectNames ch
          evs := evs ++ es
          if collectNames then names := names ++ ns
        return (evs, names)
      | _, _ =>
        let mut evs : Array RawEvent := #[]
        let mut names : Array Name := #[]
        for ch in children do
          let (es, ns) ← walkInfoTree w ctx? rootMCtx? collectNames ch
          evs := evs ++ es
          if collectNames then names := names ++ ns
        return (evs, names)
    | .ofTermInfo termInfo =>
      let mut names : Array Name := #[]
      if collectNames && (termInfo.stx.getRange? (canonicalOnly := true)).isSome then
        match termInfo.expr.getAppFn with
        | .const c _ =>
          names := names.push c
        | .fvar fid =>
          if let some ldecl := termInfo.lctx.find? fid then
            if ldecl.isAuxDecl then
              let baseName := ldecl.userName.eraseMacroScopes
              if let some mapped := w.localAliases.get? baseName then
                for targetName in mapped do
                  names := names.push targetName
            if let some val := ldecl.value? then
              for c in val.getUsedConstants do
                names := names.push c
        | _ => pure ()
      let mut evs : Array RawEvent := #[]
      for ch in children do
        let (es, ns) ← walkInfoTree w ctx? rootMCtx? collectNames ch
        evs := evs ++ es
        if collectNames then names := names ++ ns
      return (evs, names)
    | _ =>
      let mut evs : Array RawEvent := #[]
      let mut names : Array Name := #[]
      for ch in children do
        let (es, ns) ← walkInfoTree w ctx? rootMCtx? collectNames ch
        evs := evs ++ es
        if collectNames then names := names ++ ns
      return (evs, names)

private structure GoalRecord where
  mvar : MVarId
  ctx : ContextInfo
  mctx : MetavarContext
  rootMCtxAfter : MetavarContext

private structure GoalCollector where
  idByMVar : Std.HashMap MVarId Nat := {}
  records : Array GoalRecord := #[]

private def registerGoal (mvar : MVarId) (ctx : ContextInfo) (mctx : MetavarContext)
    (rootMCtxAfter : MetavarContext) : StateM GoalCollector Unit := do
  if (← get).idByMVar.contains mvar then return
  if (mctx.findDecl? mvar).isNone then return
  let id := (← get).records.size
  modify fun s => {
    idByMVar := s.idByMVar.insert mvar id
    records := s.records.push { mvar, ctx, mctx, rootMCtxAfter }
  }

private partial def collectEventGoals (ev : RawEvent) : StateM GoalCollector Unit := do
  for g in ev.ti.goalsBefore do
    registerGoal g ev.ctx ev.ti.mctxBefore ev.rootMCtxAfter
  for ch in ev.children do
    collectEventGoals ch
  for g in ev.ti.goalsAfter do
    registerGoal g ev.ctx ev.ti.mctxAfter ev.rootMCtxAfter

private def ppExprLine (e : Expr) : MetaM String := do
  try
    let fmt ← PrettyPrinter.ppExpr (← instantiateMVars e)
    return normalizeSpace (fmt.pretty 1000)
  catch _ =>
    return normalizeSpace (toString e)

private structure HypItem where
  name : String
  type : String
  value : Option String
  deriving BEq, Hashable

private def ppGoalInfo (rec : GoalRecord) (goalSet : Std.HashSet MVarId)
    : IO (Option String × Array HypItem × String × String × Option String) := do
  let (finalStr, closedBy?) := classifyGoalFinal rec.rootMCtxAfter goalSet rec.mvar
  let action : MetaM (Option String × Array HypItem × String) := do
    match (← getMCtx).findDecl? rec.mvar with
    | none => return (none, #[], "?")
    | some mdecl =>
      let tag? :=
        if mdecl.userName.isAnonymous then none
        else some mdecl.userName.eraseMacroScopes.toString
      let tactic := mdecl.kind.isSyntheticOpaque
      let lctx : LocalContext := Id.run <| mdecl.lctx.sanitizeNames.run' { options := (← getOptions) }
      Meta.withLCtx lctx mdecl.localInstances do
        let mut hs : Array HypItem := #[]
        for ldecl in lctx do
          if ldecl.isAuxDecl || ldecl.isImplementationDetail then continue
          let hName := ldecl.userName.simpMacroScopes.toString
          let hType ← ppExprLine ldecl.type
          let hVal? ← match ldecl with
            | .ldecl _ _ _ _ val (nondep := false) .. =>
              let val ← instantiateMVars val
              if ← Meta.ppGoal.shouldShowLetValue tactic val then
                pure (some (← ppExprLine val))
              else
                pure (some "⋯")
            | _ => pure none
          hs := hs.push { name := hName, type := hType, value := hVal? }
        let tgt ← ppExprLine mdecl.type
        return (tag?, hs, tgt)
  let (tag?, hs, tgt) ←
    try
      let res ← rec.ctx.runCoreM (action.run {} { mctx := rec.mctx })
      pure res.1
    catch _ =>
      pure (none, #[], "?")
  return (tag?, hs, tgt, finalStr, closedBy?)

private structure StepEmitState where
  steps : Array Json := #[]

private partial def emitEvents (input : String) (fileMap : FileMap)
    (idByMVar : Std.HashMap MVarId Nat) (goalSet : Std.HashSet MVarId)
    (allGoalMVars : Array MVarId) (knownNames : NameSet) (ev : RawEvent)
    : StateM StepEmitState (Json × Std.HashSet MVarId) := do
  let stepId := (← get).steps.size
  let startPos := fileMap.toPosition ev.range.start
  let endPos := fileMap.toPosition ev.range.stop
  let text := elideStepText input fileMap ev.range ev.children

  let beforeIds := ev.ti.goalsBefore.toArray.filterMap (idByMVar.get? ·)
  let afterIds := ev.ti.goalsAfter.toArray.filterMap (idByMVar.get? ·)
  let mut assignedMVars : Array MVarId := #[]
  let mut assignedIds : Array Nat := #[]
  let mut declaredIds : Array Nat := #[]
  for m in allGoalMVars do
    let gid := idByMVar.get! m
    let wasAssigned := isAssignedOrDelayed ev.ti.mctxBefore m
    let nowAssigned := isAssignedOrDelayed ev.ti.mctxAfter m
    if !wasAssigned && nowAssigned then
      assignedMVars := assignedMVars.push m
      assignedIds := assignedIds.push gid
    let wasDecl := (ev.ti.mctxBefore.findDecl? m).isSome
    let nowDecl := (ev.ti.mctxAfter.findDecl? m).isSome
    if !wasDecl && nowDecl then
      declaredIds := declaredIds.push gid

  let mut reachJson : Array Json := #[]
  for m in assignedMVars do
    let gid := idByMVar.get! m
    let reached := reachGoals ev.ti.mctxAfter goalSet m |>.filterMap (idByMVar.get? ·)
    reachJson := reachJson.push (Json.arr #[toJson gid, toJson reached])

  modify fun s => { s with steps := s.steps.push Json.null }

  let mut childJsons : Array Json := #[]
  let mut childAssigned : Std.HashSet MVarId := {}
  for ch in ev.children do
    let (cj, ca) ← emitEvents input fileMap idByMVar goalSet allGoalMVars knownNames ch
    childJsons := childJsons.push cj
    for m in ca do
      childAssigned := childAssigned.insert m

  let ownAssignedMVars := assignedMVars.filter (!childAssigned.contains ·)
  let mut nameSet : NameSet := {}
  for n in ev.names do
    nameSet := nameSet.insert n
  if !ownAssignedMVars.isEmpty then
    let direct := directStepConsts ev.ti.mctxAfter goalSet ownAssignedMVars
    for c in direct.toArray do
      if knownNames.contains c then
        nameSet := nameSet.insert c

  let stepJson := Json.mkObj [
    ("id", toJson stepId),
    ("kind", toJson ev.ti.stx.getKind.toString),
    ("text", toJson text),
    ("span", spanToJson startPos.line startPos.column endPos.line endPos.column),
    ("names", toJson (nameSet.toArray.qsort Name.lt |>.map Name.toString))
  ]
  modify fun s => { s with steps := s.steps.set! stepId stepJson }

  let mut allAssigned := childAssigned
  for m in assignedMVars do
    allAssigned := allAssigned.insert m

  return (Json.mkObj [
    ("step", toJson stepId),
    ("before", toJson beforeIds),
    ("after", toJson afterIds),
    ("assigned", toJson assignedIds),
    ("declared", toJson declaredIds),
    ("reach", Json.arr reachJson),
    ("children", Json.arr childJsons)
  ], allAssigned)

private def posInDeclRange (r : DeclarationRange) (pos : Position) : Bool :=
  (r.pos.line < pos.line || (r.pos.line == pos.line && r.pos.column ≤ pos.column)) &&
  (pos.line < r.endPos.line || (pos.line == r.endPos.line && pos.column ≤ r.endPos.column))

private def rangeUnion (a b : DeclarationRange) : DeclarationRange :=
  let startPos :=
    if a.pos.line < b.pos.line || (a.pos.line == b.pos.line && a.pos.column ≤ b.pos.column) then
      a.pos
    else b.pos
  let endPos :=
    if a.endPos.line > b.endPos.line || (a.endPos.line == b.endPos.line && a.endPos.column ≥ b.endPos.column) then
      a.endPos
    else b.endPos
  { pos := startPos, endPos := endPos, charUtf16 := a.charUtf16, endCharUtf16 := a.endCharUtf16 }

private def extractOneTarget (setup : ModuleSetup) (filePath src : String)
    (inputCtx : Parser.InputContext) (finalState : Elab.Frontend.State)
    (privateEnv : Environment) (tacticKinds : Parser.SyntaxNodeKindSet)
    (localDeclRanges : Array (Name × DeclarationRange × Bool))
    (fileMessages : Array (String × Position × String)) (targetQuery : String)
    : IO (Except String Json) := do
  let coreCtx : Core.Context := { fileName := filePath, fileMap := inputCtx.fileMap }
  let targetRes ← (resolveTarget privateEnv targetQuery).toIO' coreCtx { env := privateEnv }
  let target ← match targetRes with
    | .ok n => pure n
    | .error msg => return .error msg

  let some targetCi := privateEnv.checked.get.find? target <|> privateEnv.find? target
    | return .error s!"theorem '{target}' not found in environment"
  if targetCi.isUnsafe then
    return .error s!"'{target}' is an unsafe declaration and cannot be checked as a theorem"
  if !(targetCi matches .thmInfo _ | .axiomInfo _) then
    return .error s!"'{target}' is a {kindStr targetCi}, not a theorem"

  let inPackage (n : Name) : Bool :=
    match privateEnv.getModuleIdxFor? n with
    | none => true
    | some idx =>
      let modName := privateEnv.header.moduleNames[idx.toNat]!
      match setup.package? with
      | some pkg =>
        setup.importArts.contains modName && privateEnv.getModulePackageByIdx? idx == some pkg
      | none => false

  let targetAxioms ← (collectAxioms target : CoreM (Array Name)).toIO' coreCtx { env := privateEnv }
  let targetRanges ← (findDeclarationRanges? target : CoreM (Option DeclarationRanges)).toIO'
    coreCtx { env := privateEnv }

  let targetByteRange? : Option Syntax.Range :=
    targetRanges.map fun r =>
      { start := inputCtx.fileMap.ofPosition r.range.pos
        stop := inputCtx.fileMap.ofPosition r.range.endPos }

  let mutualByteRange? : Option Syntax.Range :=
    match targetByteRange? with
    | some tr =>
      finalState.commands.foldl (init := none) fun acc cmd =>
        match acc with
        | some r => some r
        | none => findMutualRange tr cmd
    | none => none

  let ownRange? : Option DeclarationRange := targetRanges.map (·.range)

  let mutualDeclRange? : Option DeclarationRange :=
    mutualByteRange?.map fun mr =>
      let mPos := inputCtx.fileMap.toPosition mr.start
      let mEnd := inputCtx.fileMap.toPosition mr.stop
      { pos := mPos, endPos := mEnd, charUtf16 := mPos.column, endCharUtf16 := mEnd.column }

  let findOwnerOfPlace (pos : Position) : Option Name :=
    (localDeclRanges.find? fun (_, r, _) => posInDeclRange r pos).map (·.1)

  let mutualSiblingNames : Array Name :=
    match mutualDeclRange? with
    | some mr =>
      localDeclRanges.foldl (init := #[]) fun acc (nm, r, isThm) =>
        if isThm && posInDeclRange mr r.pos && posInDeclRange mr r.endPos && !acc.contains nm then
          acc.push nm
        else
          acc
    | none => #[]

  let mut work : Array Name := #[target]
  let mut seen : NameSet := ({} : NameSet).insert target
  let mut knownNames : NameSet := {}
  let mut pendingDecls : Array (Name × ConstantInfo × Bool × Bool × NameSet × Array SorryHit) := #[]
  let mut outsideJson : Array Json := #[]

  let mut idx := 0
  while idx < work.size do
    let n := work[idx]!
    idx := idx + 1
    let some ci := privateEnv.checked.get.find? n <|> privateEnv.find? n | continue
    if inPackage n then
      knownNames := knownNames.insert n
      let (usesSet, sorryHits0) := scanConstant ci
      let (visible, isUserDef) ← (classifyDecl privateEnv target n ci).toIO'
        coreCtx { env := privateEnv }
      let usesArr := usesSet.toArray.qsort Name.lt
      for u in usesArr do
        if !seen.contains u then
          seen := seen.insert u
          work := work.push u
      pendingDecls := pendingDecls.push (n, ci, visible, isUserDef, usesSet, sorryHits0)
    else
      let axs ← (collectAxioms n : CoreM (Array Name)).toIO' coreCtx { env := privateEnv }
      if (ci matches .thmInfo _) || !axs.isEmpty then
        knownNames := knownNames.insert n
        let home := match privateEnv.getModuleIdxFor? n with
          | some mIdx => privateEnv.header.moduleNames[mIdx.toNat]!.toString
          | none => setup.name.toString
        outsideJson := outsideJson.push <| Json.mkObj [
          ("name", toJson n.toString),
          ("kind", toJson (kindStr ci)),
          ("home", toJson home),
          ("axioms", toJson (axs.qsort Name.lt |>.map Name.toString))
        ]

  let mut declsJson : Array Json := #[]
  for (n, ci, visible, isUserDef, usesSet, sorries0) in pendingDecls do
    let ranges ← (findDeclarationRanges? n : CoreM (Option DeclarationRanges)).toIO'
      coreCtx { env := privateEnv }
    let lineJson := match ranges with
      | some r => toJson r.selectionRange.pos.line
      | none => Json.null
    let docJson ← if visible then do
        let doc? ← findDocString? privateEnv n (includeBuiltin := false)
        pure (match doc? with | some d => toJson d.trimAscii.toString | none => Json.null)
      else pure Json.null
    let stmt ← if visible then ppType privateEnv ci.type else pure ""
    let isCurrentMod := (privateEnv.getModuleIdxFor? n).isNone
    let modStr := match privateEnv.getModuleIdxFor? n with
      | some mIdx => privateEnv.header.moduleNames[mIdx.toNat]!.toString
      | none => setup.name.toString
    let usesArr := usesSet.toArray.qsort Name.lt
    let mut seenSorryKeys : Std.HashSet String := {}
    let mut sorriesJson : Array Json := #[]
    for h in sorries0 do
      let key := match h.at? with
        | some (l, c) => s!"{h.synthetic}:{l}:{c}"
        | none => s!"{h.synthetic}:none"
      if !seenSorryKeys.contains key then
        seenSorryKeys := seenSorryKeys.insert key
        let ownerJson :=
          if isCurrentMod && !visible && !isUserDef then
            match h.at? with
            | some (l, c) =>
              match findOwnerOfPlace ⟨l, c⟩ with
              | some owner => toJson (privateToUserName owner).toString
              | none => Json.null
            | none => Json.null
          else
            Json.null
        sorriesJson := sorriesJson.push <| Json.mkObj [
          ("synthetic", toJson h.synthetic),
          ("at", match h.at? with | some (l, c) => placeToJson l c | none => Json.null),
          ("in", ownerJson)
        ]
    let groupNames :=
      if n == target then
        let gSet0 := ci.all.foldl (init := ({} : NameSet)) fun acc gn => acc.insert gn
        let gSet := mutualSiblingNames.foldl (init := gSet0) fun acc sib => acc.insert sib
        gSet.toArray.qsort Name.lt |>.map Name.toString
      else
        (ci.all.map Name.toString).toArray
    declsJson := declsJson.push <| Json.mkObj [
      ("name", toJson n.toString),
      ("userName", toJson (privateToUserName n).toString),
      ("kind", toJson (kindStr ci)),
      ("visible", toJson visible),
      ("isUserDef", toJson isUserDef),
      ("module", toJson modStr),
      ("line", lineJson),
      ("doc", docJson),
      ("statement", toJson stmt),
      ("group", toJson groupNames),
      ("uses", toJson (usesArr.map Name.toString)),
      ("sorries", Json.arr sorriesJson)
    ]

  let mut localAliases : Std.HashMap Name (Array Name) := {}
  let targetUser := privateToUserName target
  let targetPrefix := targetUser.toString ++ "."
  let parentPrefix :=
    match targetUser with
    | .str p _ => if p.isAnonymous then "" else p.toString ++ "."
    | _ => ""
  for (n, _, _, _, _, _) in pendingDecls do
    let u := privateToUserName n
    let uStr := u.toString
    if uStr.startsWith targetPrefix then
      let suffixStr := (uStr.drop targetPrefix.length).toString
      let aliasName := Name.mkSimple suffixStr
      let prev := localAliases.getD aliasName #[]
      if !prev.contains n then
        localAliases := localAliases.insert aliasName (prev.push n)
    else if !parentPrefix.isEmpty && uStr.startsWith parentPrefix then
      let suffixStr := (uStr.drop parentPrefix.length).toString
      let aliasName := Name.mkSimple suffixStr
      let prev := localAliases.getD aliasName #[]
      if !prev.contains n then
        localAliases := localAliases.insert aliasName (prev.push n)
  for sib in mutualSiblingNames do
    let u := privateToUserName sib
    if let .str _ leaf := u then
      let aliasName := Name.mkSimple leaf
      let prev := localAliases.getD aliasName #[]
      if !prev.contains sib then
        localAliases := localAliases.insert aliasName (prev.push sib)
  if let .str _ leaf := targetUser then
    let aliasName := Name.mkSimple leaf
    let prev := localAliases.getD aliasName #[]
    if !prev.contains target then
      localAliases := localAliases.insert aliasName (prev.push target)
  for (nm, _, isThm) in localDeclRanges do
    if isThm then
      let u := privateToUserName nm
      let uStr := u.toString
      if !parentPrefix.isEmpty && uStr.startsWith parentPrefix then
        let suffixStr := (uStr.drop parentPrefix.length).toString
        let aliasName := Name.mkSimple suffixStr
        let prev := localAliases.getD aliasName #[]
        if !prev.contains nm then
          localAliases := localAliases.insert aliasName (prev.push nm)
  for (nm, _, isThm) in localDeclRanges do
    if isThm then
      let u := privateToUserName nm
      if let .str _ leaf := u then
        let aliasName := Name.mkSimple leaf
        let prev := localAliases.getD aliasName #[]
        if prev.isEmpty then
          localAliases := localAliases.insert aliasName #[nm]

  let (bodySpans, termSpans, exactBodyBySpans, hasTermBodyPart, structRoots) :=
    match targetByteRange? with
    | some tr =>
      finalState.commands.foldl (init := (#[], #[], #[], false, #[]))
        fun (b, t, e, tp, sr) cmd => collectBodySpans tr cmd b t e tp sr
    | none => (#[], #[], #[], false, #[])

  let missingStructField ←
    if structRoots.isEmpty then pure false
    else do
      let mut anyMissing := false
      for fieldsStx in structRoots do
        if !anyMissing then
          let entries := extractStructFieldEntries fieldsStx
          let miss ←
            try
              (hasMissingStructFields targetCi.type entries).run' {} {}
                |>.toIO' coreCtx { env := privateEnv }
            catch _ => pure false
          if miss then anyMissing := true
      pure anyMissing

  let allAllowedSpans :=
    let combined := bodySpans ++ termSpans
    if combined.isEmpty then
      match targetByteRange? with
      | some tr => #[tr]
      | none => #[]
    else
      combined

  let walkCtx : TreeWalkCtx := {
    target
    input := src
    tacticKinds
    exactBodyBySpans
    termSpans
    allAllowedSpans
    localAliases
  }

  let (topEvents, walkState) :=
    (do
      let mut evs : Array RawEvent := #[]
      for tree in finalState.commandState.infoState.trees do
        let (tEvs, _) ← walkInfoTree walkCtx none none false tree
        evs := evs ++ tEvs
      return evs).run ({} : TreeWalkState)

  let scriptJson ←
    if walkState.roots.isEmpty then
      pure Json.null
    else do
      let (_, collector) :=
        (do
          for r in walkState.roots do
            registerGoal r.goal r.ctx r.mctxBefore r.mctxAfter
          for ev in topEvents do
            collectEventGoals ev).run ({} : GoalCollector)

      let mut goalSet : Std.HashSet MVarId := {}
      let mut allGoalMVars : Array MVarId := #[]
      for rec in collector.records do
        goalSet := goalSet.insert rec.mvar
        allGoalMVars := allGoalMVars.push rec.mvar

      let mut hypMap : Std.HashMap HypItem Nat := {}
      let mut hypsJson : Array Json := #[]
      let mut goalsJson : Array Json := #[]
      for (rec, gid) in collector.records.zipIdx do
        let (tag?, hs, tgt, finalStr, closedBy?) ← ppGoalInfo rec goalSet
        let mut hIds : Array Nat := #[]
        for h in hs do
          match hypMap.get? h with
          | some hid => hIds := hIds.push hid
          | none =>
            let hid := hypsJson.size
            hypMap := hypMap.insert h hid
            hypsJson := hypsJson.push <| Json.mkObj [
              ("name", toJson h.name),
              ("type", toJson h.type),
              ("value", match h.value with | some v => toJson v | none => Json.null)
            ]
            hIds := hIds.push hid
        goalsJson := goalsJson.push <| Json.mkObj [
          ("id", toJson gid),
          ("tag", match tag? with | some t => toJson t | none => Json.null),
          ("hyps", toJson hIds),
          ("target", toJson tgt),
          ("final", toJson finalStr),
          ("closedBy", match closedBy? with | some c => toJson c | none => Json.null)
        ]

      let mut rootsJson : Array Json := #[]
      let mut seenRootGoals : Std.HashSet Nat := {}
      let mut bodyRootCount := 0
      let mut hasTermRoot := false
      for r in walkState.roots do
        if let some gid := collector.idByMVar.get? r.goal then
          if !seenRootGoals.contains gid then
            seenRootGoals := seenRootGoals.insert gid
            if r.whereKind == "body" then bodyRootCount := bodyRootCount + 1
            else if r.whereKind == "term" then hasTermRoot := true
            rootsJson := rootsJson.push <| Json.mkObj [
              ("goal", toJson gid),
              ("where", toJson r.whereKind)
            ]

      let isPartial :=
        hasTermRoot || hasTermBodyPart || missingStructField || (bodyRootCount == 0)

      let (eventsJson, stepState) :=
        (topEvents.mapM fun ev => do
          let (ej, _) ← emitEvents src inputCtx.fileMap collector.idByMVar goalSet
            allGoalMVars knownNames ev
          return ej).run ({} : StepEmitState)

      let bodyText :=
        match bodySpans[0]? with
        | some b => sliceInput src b.start b.stop
        | none =>
          match targetByteRange? with
          | some tr => sliceInput src tr.start tr.stop
          | none => ""

      pure <| Json.mkObj [
        ("bodyText", toJson bodyText),
        ("roots", Json.arr rootsJson),
        ("goals", Json.arr goalsJson),
        ("hyps", Json.arr hypsJson),
        ("steps", Json.arr stepState.steps),
        ("events", Json.arr eventsJson),
        ("partial", toJson isPartial)
      ]

  let targetHasSorryAx := targetAxioms.contains ``sorryAx
  let targetUserName := (privateToUserName target).toString
  let targetShortName := ((privateToUserName target).updatePrefix .anonymous).toString
  let mut effectiveRange? := ownRange?
  let mut msgsJson : Array Json := #[]
  for (sev, pos, txt) in fileMessages do
    let inOwn := match ownRange? with
      | some r => posInDeclRange r pos
      | none => true
    let inMutualGroupErr :=
      !inOwn && sev == "error" && targetHasSorryAx &&
      (match mutualDeclRange? with
       | some mr =>
         posInDeclRange mr pos &&
         ((findOwnerOfPlace pos).isNone
           || containsNameWord txt targetUserName
           || containsNameWord txt targetShortName)
       | none => false)
    if inOwn || inMutualGroupErr then
      msgsJson := msgsJson.push <| Json.mkObj [
        ("severity", toJson sev),
        ("at", placeToJson pos.line pos.column),
        ("text", toJson txt)
      ]
      if inMutualGroupErr then
        let pt : DeclarationRange :=
          { pos, endPos := pos, charUtf16 := pos.column, endCharUtf16 := pos.column }
        effectiveRange? := some (match effectiveRange? with | some r => rangeUnion r pt | none => pt)

  let targetSpanJson := match effectiveRange? with
    | some r => spanToJson r.pos.line r.pos.column r.endPos.line r.endPos.column
    | none => spanToJson 1 0 1 0

  return .ok <| Json.mkObj [
    ("format", toJson (1 : Nat)),
    ("lean", toJson s!"v{Lean.versionString}"),
    ("file", toJson filePath),
    ("module", toJson setup.name.toString),
    ("package", match setup.package? with | some p => toJson p | none => Json.null),
    ("target", toJson target.toString),
    ("targetSpan", targetSpanJson),
    ("axioms", toJson (targetAxioms.qsort Name.lt |>.map Name.toString)),
    ("decls", Json.arr declsJson),
    ("outside", Json.arr outsideJson),
    ("script", scriptJson),
    ("messages", Json.arr msgsJson)
  ]

private unsafe def runExtract (setupPath outPath filePath : String) (targetQueries : Array String)
    : IO UInt32 := do
  initSearchPath (← getBuildDir)
  enableInitializersExecution
  let setup ← ModuleSetup.load setupPath
  for dynlib in setup.dynlibs do
    Lean.loadDynlib dynlib
  let input ← IO.FS.readFile filePath
  let inputCtx := Parser.mkInputContext input filePath
  let src := inputCtx.fileMap.source
  let (header, parserState, messages) ← Parser.parseHeader inputCtx
  if setup.isModule || HeaderSyntax.isModule header then
    IO.eprintln s!"statechart: Lean module-header files are not supported in v1 ({filePath})"
    return 2
  let opts := Elab.async.set setup.options.toOptions false
  let imports := setup.imports?.getD (HeaderSyntax.imports header)
  let (env, messages) ← Elab.processHeaderCore
    (HeaderSyntax.startPos header)
    imports
    false
    opts
    messages
    inputCtx
    (plugins := setup.plugins)
    (mainModule := setup.name)
    (package? := setup.package?)
    (arts := setup.importArts)
    (headerStx? := some header)
  let cmdState := { Command.mkState env messages opts with infoState.enabled := true }
  let finalState ← Elab.IO.processCommands inputCtx parserState cmdState
  let env := finalState.commandState.env
  let privateEnv := env.setExporting false
  let coreCtx : Core.Context := { fileName := filePath, fileMap := inputCtx.fileMap }

  let tacticKinds : Parser.SyntaxNodeKindSet :=
    match (Parser.parserExtension.getState privateEnv).categories.find? `tactic with
    | some cat => cat.kinds
    | none => {}

  let localDecls := privateEnv.constants.foldStage2 (fun acc n ci => acc.push (n, ci)) #[]
  let mut rawLocalRanges : Array (Name × DeclarationRange × Bool × Nat) := #[]
  for (n, ci) in localDecls do
    let isThm := ci matches .thmInfo _
    let isDef := ci matches .defnInfo _
    if isThm || isDef then
      let ranges ← (findDeclarationRanges? n : CoreM (Option DeclarationRanges)).toIO'
        coreCtx { env := privateEnv }
      if let some r := ranges then
        if !(← (isCompilerGeneratedThm privateEnv n).toIO' coreCtx { env := privateEnv }) then
          let sByte := (inputCtx.fileMap.ofPosition r.range.pos).byteIdx
          let eByte := (inputCtx.fileMap.ofPosition r.range.endPos).byteIdx
          let width := if eByte >= sByte then eByte - sByte else 0
          rawLocalRanges := rawLocalRanges.push (n, r.range, isThm, width)
  let localDeclRanges : Array (Name × DeclarationRange × Bool) :=
    (rawLocalRanges.qsort fun a b =>
      if a.2.2.2 != b.2.2.2 then a.2.2.2 < b.2.2.2
      else Name.lt a.1 b.1).map fun (n, r, isThm, _) => (n, r, isThm)

  let mut fileMessages : Array (String × Position × String) := #[]
  for msg in finalState.commandState.messages.toList do
    if msg.fileName == filePath && (msg.severity == .error || msg.severity == .warning) then
      let sev := if msg.severity == .error then "error" else "warning"
      let txt ← msg.data.toString
      fileMessages := fileMessages.push (sev, msg.pos, txt.trimAscii.toString)

  let mut outLines : Array String := #[]
  for query in targetQueries do
    match ← extractOneTarget setup filePath src inputCtx finalState privateEnv tacticKinds
        localDeclRanges fileMessages query with
    | .ok factsJson => outLines := outLines.push factsJson.compress
    | .error msg =>
      IO.eprintln s!"statechart: {msg}"
      return 2
  IO.FS.writeFile outPath ("\n".intercalate outLines.toList ++ "\n")
  return 0

def main (args : List String) : IO UInt32 := do
  match args with
  | setupPath :: outPath :: filePath :: targets@(_ :: _) =>
    unsafe runExtract setupPath outPath filePath targets.toArray
  | _ =>
    IO.eprintln "usage: lean --run Extract.lean <setup.json> <out.ndjson> <file.lean> <theorem>..."
    return 2
