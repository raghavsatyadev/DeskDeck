function Protect-DeskDeckDataDir {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,
        [string[]]$ExtraAllowedSids = @(),
        [string]$OwnerSid = 'S-1-5-32-544'
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        throw "Data directory does not exist: '$Path'."
    }

    $allowedSids = [System.Collections.Generic.List[string]]::new()
    foreach ($baseSid in @('S-1-5-18', 'S-1-5-32-544')) {
        $allowedSids.Add($baseSid)
    }
    foreach ($extra in $ExtraAllowedSids) {
        if ([string]::IsNullOrWhiteSpace($extra)) { continue }
        $normalized = $extra.Trim().TrimStart('*')
        if (-not ($allowedSids -contains $normalized)) {
            $allowedSids.Add($normalized)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($OwnerSid)) {
        $normalizedOwner = $OwnerSid.Trim().TrimStart('*')
        & icacls $Path /setowner "*$normalizedOwner" /T /C | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to set owner (*$normalizedOwner) on '$Path' (icacls exit code $LASTEXITCODE)."
        }
    }

    # Reset root first so any pre-existing explicit entries (e.g. Users) are cleared
    & icacls $Path /reset | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to reset ACLs on root '$Path' (icacls exit code $LASTEXITCODE)."
    }

    # Disable inheritance on root only (no /T) and grant inheritable Full Control to allowed SIDs
    $grantArgs = [System.Collections.Generic.List[string]]::new()
    $grantArgs.Add($Path)
    $grantArgs.Add('/inheritance:r')
    foreach ($sid in $allowedSids) {
        $grantArgs.Add('/grant:r')
        $grantArgs.Add("*${sid}:(OI)(CI)F")
    }
    & icacls @grantArgs | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to set root ACLs on '$Path' (icacls exit code $LASTEXITCODE)."
    }

    # Reset all children so every child file/folder inherits only the root ACL
    $topChildren = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)
    if ($topChildren.Count -gt 0) {
        & icacls (Join-Path $Path '*') /reset /T /C | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to reset child ACLs under '$Path' (icacls exit code $LASTEXITCODE)."
        }
    }

    # Verify end state by SID (locale-independent)
    $resolveSid = {
        param($identityRef)
        if ($identityRef -is [System.Security.Principal.SecurityIdentifier]) {
            return $identityRef.Value
        }
        return $identityRef.Translate([System.Security.Principal.SecurityIdentifier]).Value
    }

    $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
    $allowType = [System.Security.AccessControl.AccessControlType]::Allow
    $bothInherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit

    $rootAcl = Get-Acl -LiteralPath $Path
    if (-not $rootAcl.AreAccessRulesProtected) {
        throw "ACL verification failed: inheritance is still enabled on root '$Path'."
    }
    $rootGranted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($rule in $rootAcl.Access) {
        $sid = & $resolveSid $rule.IdentityReference
        if ($rule.AccessControlType -ne $allowType) {
            throw "ACL verification failed: unexpected $($rule.AccessControlType) entry for SID '$sid' on '$Path'."
        }
        if (-not ($allowedSids -contains $sid)) {
            throw "ACL verification failed: unexpected account SID '$sid' remains on '$Path'."
        }
        $hasFull = (($rule.FileSystemRights -band $fullControl) -eq $fullControl)
        $hasInherit = (($rule.InheritanceFlags -band $bothInherit) -eq $bothInherit)
        $noPropRestrict = ($rule.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None)
        if ($hasFull -and $hasInherit -and $noPropRestrict) {
            $null = $rootGranted.Add($sid)
        }
    }
    foreach ($reqSid in $allowedSids) {
        if (-not $rootGranted.Contains($reqSid)) {
            throw "ACL verification failed: SID '$reqSid' lacks inheritable FullControl on root '$Path'."
        }
    }

    $allChildren = @(Get-ChildItem -LiteralPath $Path -Recurse -Force -ErrorAction Stop)
    foreach ($child in $allChildren) {
        $childAcl = Get-Acl -LiteralPath $child.FullName
        if ($childAcl.AreAccessRulesProtected) {
            throw "ACL verification failed: inheritance is disabled on child '$($child.FullName)'."
        }
        $childGranted = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($rule in $childAcl.Access) {
            $sid = & $resolveSid $rule.IdentityReference
            if (-not $rule.IsInherited) {
                throw "ACL verification failed: unexpected explicit entry for SID '$sid' on child '$($child.FullName)'."
            }
            if ($rule.AccessControlType -ne $allowType) {
                throw "ACL verification failed: unexpected $($rule.AccessControlType) entry for SID '$sid' on child '$($child.FullName)'."
            }
            if (-not ($allowedSids -contains $sid)) {
                throw "ACL verification failed: unexpected account SID '$sid' remains on child '$($child.FullName)'."
            }
            if (($rule.FileSystemRights -band $fullControl) -eq $fullControl) {
                $null = $childGranted.Add($sid)
            }
        }
        foreach ($reqSid in $allowedSids) {
            if (-not $childGranted.Contains($reqSid)) {
                throw "ACL verification failed: child '$($child.FullName)' is missing inherited FullControl for SID '$reqSid'."
            }
        }
    }
}
